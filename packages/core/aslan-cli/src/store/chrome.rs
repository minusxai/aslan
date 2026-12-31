//! Single-use Chrome pairing codes and independently revocable credentials.
//! Only the opt-in native messaging helper needs to recover its own token.
use super::{now_ms, StateStore};
use anyhow::Result;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

fn digest(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}

fn secret(prefix: &str) -> String {
    format!(
        "{prefix}_{}{}",
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    )
}

impl StateStore {
    pub fn chrome_link_code(&self) -> Result<String> {
        let code = secret("pair");
        self.conn.lock().unwrap().execute(
            "INSERT OR REPLACE INTO chrome_pairing (slot, digest, expires) VALUES (1, ?1, ?2)",
            params![digest(&code), now_ms() + 300_000],
        )?;
        Ok(code)
    }

    pub fn exchange_chrome_code(&self, code: &str) -> Result<Option<(String, String)>> {
        if !code.starts_with("pair_") {
            return Ok(None);
        }
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        if tx.execute(
            "DELETE FROM chrome_pairing WHERE digest=?1 AND expires>?2",
            params![digest(code), now_ms()],
        )? != 1
        {
            return Ok(None);
        }
        let id = Uuid::new_v4().to_string();
        let token = secret("chrome");
        tx.execute(
            "INSERT INTO chrome_devices (id, digest, created) VALUES (?1, ?2, ?3)",
            params![id, digest(&token), now_ms()],
        )?;
        tx.commit()?;
        Ok(Some((id, token)))
    }

    pub fn chrome_id(&self, token: &str) -> Result<Option<String>> {
        if !token.starts_with("chrome_") {
            return Ok(None);
        }
        Ok(self
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT id FROM chrome_devices WHERE digest=?1",
                [digest(token)],
                |r| r.get(0),
            )
            .optional()?)
    }

    pub fn chrome_digest_active(&self, hash: &str) -> Result<bool> {
        Ok(self.conn.lock().unwrap().query_row(
            "SELECT EXISTS(SELECT 1 FROM chrome_devices WHERE digest=?1)",
            [hash],
            |r| r.get(0),
        )?)
    }

    pub fn chrome_devices(&self) -> Result<Vec<Value>> {
        let conn = self.conn.lock().unwrap();
        let mut query = conn.prepare(
            "SELECT id, created, native_token IS NOT NULL FROM chrome_devices ORDER BY created",
        )?;
        let rows = query.query_map([], |r| Ok(json!({
            "id": r.get::<_,String>(0)?, "createdAt": r.get::<_,i64>(1)?, "native": r.get::<_,bool>(2)?
        })))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn revoke_chrome(&self, id: &str) -> Result<()> {
        self.conn
            .lock()
            .unwrap()
            .execute("DELETE FROM chrome_devices WHERE id=?1", [id])?;
        Ok(())
    }

    pub fn install_native_credential(&self) -> Result<()> {
        let token = secret("chrome");
        self.conn.lock().unwrap().execute(
            "INSERT OR REPLACE INTO chrome_devices (id,digest,created,native_token) VALUES ('native',?1,?2,?3)",
            params![digest(&token), now_ms(), token],
        )?;
        Ok(())
    }

    pub fn native_credential(&self) -> Result<Option<String>> {
        Ok(self
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT native_token FROM chrome_devices WHERE id='native'",
                [],
                |r| r.get(0),
            )
            .optional()?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn single_use_expiry_restart_and_revocation() -> Result<()> {
        let dir = crate::platform::create_private_temp_dir("aslan-credential")?;
        let store = StateStore::open(&dir)?;
        let expired = store.chrome_link_code()?;
        store
            .conn
            .lock()
            .unwrap()
            .execute("UPDATE chrome_pairing SET expires=0", [])?;
        assert!(store.exchange_chrome_code(&expired)?.is_none());
        let first = store.chrome_link_code()?;
        let second = store.chrome_link_code()?;
        assert!(store.exchange_chrome_code(&first)?.is_none());
        assert!(store.chrome_id(&second)?.is_none());
        let (id, token) = store.exchange_chrome_code(&second)?.unwrap();
        assert!(store.exchange_chrome_code(&second)?.is_none());
        assert!(store.exchange_chrome_code(&token)?.is_none());
        drop(store);
        let store = StateStore::open(&dir)?;
        assert_eq!(store.chrome_id(&token)?.as_ref(), Some(&id));
        store.revoke_chrome(&id)?;
        assert!(store.chrome_id(&token)?.is_none());
        drop(store);
        std::fs::remove_dir_all(dir)?;
        Ok(())
    }
}
