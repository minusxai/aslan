// Simulated Slack, WhatsApp and Meet scenes. Replies are canned; nothing contacts Aslan or the apps shown.
// The only outside service is the browser's speech recognition (speech.js), started by an explicit click.
// The first conversation of each app comes from index.html. The others are built here.
(() => {
  const examples = document.querySelector(".examples");
  const find = (selector) => examples.querySelector(selector);
  const tabs = [...examples.querySelectorAll(".example-tab")];
  const scenes = [...examples.querySelectorAll("article")];
  const rotate = find("#rotate");
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

  // What has happened so far. Answers in one chat can depend on actions taken in another.
  const facts = { sunday: "", kiln: false, order: false, quote: "You" };
  const quoteStep = () => facts.quote === "You" ? "You send the quote tomorrow." : "Sam sends the quote tomorrow.";
  let shared; // The sample on screen in the call.
  const callSummary = () => `Dario is calling the supplier, and ${facts.quote === "You" ? "you’re" : "Sam is"} sending the quote.`;
  const cake = "Chocolate cake for 12 guests, pickup on Saturday at 3 PM.";

  // Answers and actions
  // An answer is text, or { text, actions, after }. An action either asks Aslan something else (ask),
  // opens a conversation (go), or does something (run) and then shows what was done, with a link to it (open).
  function draft(text, to, sendLabel = `Send to ${to().name}`) {
    return {
      text: `Here’s a draft: “${text}”`,
      actions: [
        { label: sendLabel, run: () => send(to(), text), done: "Sent", open: to },
        { label: "Edit", run: () => {
          const chat = to();
          // Keep anything already typed there.
          const typed = chat.draft && chat.draft !== chat.suggested && chat.draft !== text ? chat.draft.trimEnd() + "\n" : "";
          openChat(chat);
          setDraft(chat, typed + text);
          chat.app.field.focus({ preventScroll: true });
        } }
      ]
    };
  }
  const remind = (label, text) => ({ label, run: () => receive(chats.aslan, "Aslan", text), done: "Reminder set", open: () => chats.aslan });
  const SUM = /summ|recap|catch|happen|miss|notes/i;
  const WRITE = /reply|write|draft|tell|say|answer|post|line/i;

  const chats = {
    // Slack
    shop: {
      app: "slack", id: "shop-floor", members: 8,
      asks: ["@aslan Scope out the mug launch and share a plan.", "@aslan What’s the biggest risk?"],
      replies: [
        [/risk|bottleneck|blocker/i, { text: "Packaging is the tightest constraint. At $1.20 per box including freight, there’s no room for extras. Confirm the price before the first firing.", links: ["plan"] }],
        [/scope|project|launch|plan|milestone|collection|timeline/i, { text: "I mapped out a Feb 26 launch for 500 mugs. First decision: approve packaging by Feb 4 so the studio can test the fit before production.", links: ["plan"] }],
        [SUM, () => ({ text: "The last blue mug sold. The team wants to launch 500 mugs in two glazes on Feb 26 with $600 for packaging.", links: ["plan"], actions: [{ label: "See #deliveries", go: () => chats.deliveries }, remind("Remind me Friday", "Friday reminder set: check that the blue mugs arrived.")] })],
        [/tell|say|reply|write|draft|answer|customer/i, () => draft("We’re out of blue mugs until Friday. Want us to set one aside for you?", () => chats.shop, "Post here")],
        [/mug|stock|deliver|friday|when/i, "Blue mugs are sold out. The next delivery is on Friday."]
      ],
      people: (text) => /mugs?\b.*\b(until|arrive|out)|set one aside/i.test(text) && ["Sam", "Perfect. I’ll say that at the till."]
    },
    news: {
      app: "slack", id: "news", members: 14, bold: true,
      messages: [
        ["Elon", "8:50 AM", "The new moss glaze goes on sale today 🌿", ["🎉 6", "🌿 3"]],
        ["Demis", "8:58 AM", "The first bowls came out beautifully."],
        ["Elon", "9:05 AM", "Could someone write a line for the website?"]
      ],
      asks: ["@aslan Write a line for the website.", "@aslan Summarize this channel."],
      replies: [
        [SUM, "The moss glaze goes on sale today. Elon needs a line for the website."],
        [/short/i, () => draft("Moss glaze. New today.", () => chats.elon)],
        [WRITE, () => {
          const answer = draft("New today: moss glaze. Soft green, fired twice and ready for your table.", () => chats.elon);
          answer.actions.push({ label: "Make it shorter", ask: "@aslan Make it shorter." });
          return answer;
        }],
        [/glaze|sale|when/i, "The moss glaze goes on sale today."]
      ]
    },
    deliveries: {
      app: "slack", id: "deliveries", members: 5, unread: 2,
      messages: [
        ["Dario", "9:12 AM", "Three of the four boxes are here 📦", ["👍 2"]],
        ["Sam", "9:20 AM", "Box 4 is missing. That’s the one with the blue mugs."],
        ["Dario", "9:31 AM", "The courier says Friday, before noon."]
      ],
      asks: ["@aslan What’s missing?", "@aslan Write an update for the shop floor."],
      replies: [
        [WRITE, () => draft("The blue mugs arrive on Friday, before noon.", () => chats.shop, "Post in #shop-floor")],
        [/missing|box|where|mug|when|courier/i, () => ({ text: "Box 4, with the blue mugs. The courier expects to bring it on Friday, before noon.", actions: [remind("Remind me Friday", "Friday reminder set: check that box 4 arrived before noon."), { label: "Tell the shop floor", ask: "@aslan Write an update for the shop floor." }] })],
        [SUM, "Three of four boxes arrived. Box 4 is due on Friday, before noon."]
      ]
    },
    studio: {
      app: "slack", id: "studio", members: 6,
      messages: [
        ["Demis", "9:02 AM", "Kiln 1 is full until tomorrow."],
        ["Sam", "9:10 AM", "I have 20 bowls to fire today. Is there any space?"],
        ["Demis", "9:14 AM", "Kiln 2 is free from 3 PM."]
      ],
      asks: ["@aslan Find a slot for Sam’s bowls.", "@aslan Summarize this channel."],
      replies: [
        [SUM, () => facts.kiln ? "Kiln 1 is full until tomorrow. Sam’s bowls go into kiln 2 at 3 PM." : "Kiln 1 is full until tomorrow. Kiln 2 is free from 3 PM, and Sam has 20 bowls to fire."],
        [/slot|kiln|bowl|fire|space|book|when|find/i, () => facts.kiln ? "Sam’s bowls are booked into kiln 2 at 3 PM." : {
          text: "Kiln 2 is free from 3 PM. Want me to book it for Sam’s 20 bowls?",
          actions: [{ label: "Book 3 PM", stale: () => facts.kiln, done: "Kiln 2 booked for 3 PM", run: () => { facts.kiln = true; receive(chats.studio, "Sam", "Thanks! I’ll bring the bowls over at 3."); } }]
        }]
      ]
    },
    weekend: {
      app: "slack", id: "weekend-shifts", members: 5,
      messages: [
        ["Elon", "8:31 AM", "I can work on Saturday."],
        ["Sam", "8:40 AM", "I’m away on Sunday. Can anyone cover for me?"]
      ],
      asks: ["@aslan Who’s working this weekend?", "@aslan Summarize this channel."],
      replies: [[/.*(who|work|week|sunday|saturday|shift|cover|summ|recap|miss).*/i, () => facts.sunday ? `Elon has Saturday. ${facts.sunday} ${facts.sunday === "You" ? "have" : "has"} Sunday.` : {
        text: "Elon has Saturday. Nobody has Sunday yet.",
        actions: [
          { label: "Ask Dario", stale: () => facts.sunday, done: "Asked Dario", run: () => { send(chats.weekend, "Dario, could you cover Sunday?"); } },
          { label: "I’ll take Sunday", stale: () => facts.sunday, done: "Sunday is yours", run: () => { send(chats.weekend, "I’ll take Sunday."); } }
        ]
      }]],
      people: (text) => {
        if (/dario/i.test(text) && /thank/i.test(text)) return ["Dario", "Any time!"];
        if (/dario/i.test(text) && /sunday|cover/i.test(text)) {
          if (facts.sunday === "You") return ["Dario", "OK. Tell me if you’d like to swap."];
          facts.sunday = "Dario";
          return ["Dario", "Yes, I can do Sunday."];
        }
        if (/\bI(?:[’']ll| will| can)\b(?![’']t| ?not).*\bsunday\b/i.test(text)) {
          facts.sunday = "You";
          return ["Sam", "Thank you! I owe you one."];
        }
      }
    },
    sam: {
      app: "slack", id: "sam", name: "Sam", dm: true,
      messages: [
        ["Sam", "9:22 AM", "Can you check the bowl order?"],
        ["You", "9:25 AM", "Sure. What’s wrong with it?"],
        ["Sam", "9:26 AM", "The sheet says 12, but I counted 10."]
      ],
      asks: ["@aslan What should I tell Sam?", "@aslan Summarize this chat."],
      replies: [
        [SUM, "Sam counted 10 bowls, but the order sheet says 12."],
        [/.*(tell|reply|write|draft|say|answer).*/i, () => draft("Thanks for checking. I’ll ask the supplier about the 2 missing bowls.", () => chats.sam)],
        [/bowl|order|missing|many/i, "2 bowls are missing. Sam counted 10 of 12."]
      ],
      people: (text) => ["Sam", /supplier|bowl/i.test(text) ? "Great. I’ll keep the box in case they ask." : "Got it, thanks!"]
    },
    elon: {
      app: "slack", id: "elon", name: "Elon", dm: true,
      messages: [
        ["Elon", "9:30 AM", "Are you free for a quick chat about the website?"],
        ["You", "9:33 AM", "Yes, what do you need?"],
        ["Elon", "9:34 AM", "Two lines about the moss glaze, please."]
      ],
      asks: ["@aslan Write two lines for Elon.", "@aslan Summarize this chat."],
      replies: [
        [SUM, "Elon needs two lines about the moss glaze for the website."],
        [/short/i, () => draft("Moss glaze. New today.", () => chats.elon)],
        [WRITE, () => {
          const answer = draft("Meet our new moss glaze. It’s soft, green and made for every day.", () => chats.elon);
          answer.actions.push({ label: "Make it shorter", ask: "@aslan Make it shorter." });
          return answer;
        }]
      ],
      people: (text) => ["Elon", /moss|glaze/i.test(text) ? "Love it. I’ll put it on the website today." : "Thanks! I’ll take a look."]
    },
    aslan: {
      app: "slack", id: "aslan", name: "Aslan", dm: true,
      messages: [["Aslan", "9:00 AM", "Good morning! Ask me what’s new at Juniper Pottery."]],
      asks: ["What did I miss?", "Who’s working this weekend?"],
      replies: [
        [/.*(who|weekend|shift|sunday).*/i, () => ({ text: facts.sunday ? `Elon has Saturday. ${facts.sunday} ${facts.sunday === "You" ? "have" : "has"} Sunday.` : "Elon has Saturday. Nobody has Sunday yet.", actions: [{ label: "Open #weekend-shifts", go: () => chats.weekend }] })],
        [/miss|new|summ|recap|happen|catch|today/i, () => ({
          text: "Here’s what’s new at Juniper Pottery. Blue mugs sold out, and more arrive on Friday." + (facts.kiln ? "" : " Sam needs a kiln.") + (facts.sunday ? "" : " Nobody has the Sunday shift yet."),
          actions: [{ label: "#deliveries", go: () => chats.deliveries }, ...(facts.kiln ? [] : [{ label: "#studio", go: () => chats.studio }]), ...(facts.sunday ? [] : [{ label: "#weekend-shifts", go: () => chats.weekend }])]
        })]
      ]
    },

    // WhatsApp
    pottery: {
      app: "whatsapp", name: "Juniper Pottery", group: true, info: "Sam, Elon, Dario, Aslan, You",
      asks: ["@aslan Schedule a packaging call with Maya and Elon.", "@aslan What’s on the agenda?"],
      replies: [
        [/agenda|discuss|cover/i, { text: "Check the box size, confirm the total with shipping and agree on a delivery date.", links: ["invite"] }],
        [/schedule|meeting|meet|invite|calendar|call|book|maya|slot|link/i, { text: "11 overlaps with your kiln shift. I booked Tuesday, Feb 2 at 3 PM and sent the invite to Maya and Elon.", links: ["invite"] }],
        [SUM, "Maya offered 11 AM or 3 PM on Tuesday. You and Elon can both make 3 PM."]
      ]
    },
    bakery: {
      app: "whatsapp", name: "Bakery team", group: true, info: "Sam, Elon, Dario, Aslan, You",
      messages: [["Dario", "10:21", "Demis would like a birthday cake for Saturday 🍰"], ["You", "10:22", "We have room for one more!"], ["Elon", "10:24", "Great. What should we ask?"]],
      asks: ["@aslan Write a reply to Demis.", "@aslan What do we still need to know?"],
      replies: [
        [/need|know|missing|question/i, () => facts.order ? `Nothing. Demis sent the details: ${cake}` : { text: "The number of guests, the flavor and the pickup time.", actions: [{ label: "Ask Demis", ask: "@aslan Write a reply to Demis." }] }],
        [SUM, () => facts.order ? `Demis’s order: ${cake}` : "Demis wants a birthday cake for Saturday. You have room for one more order."],
        [/reply|write|draft|tell|say|answer|ask|demis/i, () => cakeReply()]
      ],
      people: (text) => /guests|pickup/i.test(text) ? ["Elon", "Great, I’ll bake it on Friday evening."] : /oven/i.test(text) && ["Elon", "Good to know. I’ll keep an eye on it."]
    },
    waSam: {
      app: "whatsapp", name: "Sam", info: "online", unread: 1,
      messages: [["You", "9:55", "Has the flour come yet?"], ["Sam", "10:01", "Yes, 6 bags."], ["Sam", "10:02", "One of them is torn, though."]],
      asks: ["@aslan What should I tell Sam?", "@aslan Summarize this chat."],
      replies: [
        [SUM, "6 bags of flour arrived. One is torn."],
        [/.*(tell|reply|write|draft|say|answer|do\b).*/i, () => draft("Please set the torn bag aside and take a photo. I’ll ask for a new one.", () => chats.waSam)],
        [/flour|bag|many|torn/i, "6 bags arrived, so you have 5 good ones."]
      ],
      people: (text) => ["Sam", text === "❤️" ? "Thanks! Come and grab a loaf." : /photo|bag|torn/i.test(text) ? "Done! It’s by the back door." : "OK 👍"]
    },
    demis: {
      app: "whatsapp", name: "Demis", info: "online",
      messages: [["Demis", "10:17", "Hi! It’s my friend’s birthday on Saturday 🎂"], ["Demis", "10:18", "Could you make a cake?"]],
      asks: ["@aslan Write a reply to Demis.", "@aslan Summarize this chat."],
      replies: [
        [/confirm|pickup|time/i, () => facts.order ? draft("3 PM on Saturday works. See you then!", () => chats.demis) : cakeReply()],
        [SUM, () => facts.order ? { text: `Demis’s order: ${cake}`, actions: [{ label: "Share with the team", run: () => send(chats.bakery, `Demis’s order: ${cake}`), done: "Shared", open: () => chats.bakery }] } : "Demis would like a birthday cake for Saturday."],
        [/.*(reply|write|draft|tell|say|answer|ask|need|know).*/i, () => facts.order ? draft("3 PM on Saturday works. See you then!", () => chats.demis) : cakeReply()]
      ],
      people: (text) => {
        if (!facts.order && /guest|flavou?r|cake/i.test(text)) return ["Demis", "12 guests, and chocolate please! Could I pick it up at 3 PM?", () => {
          facts.order = true;
          setAsks(chats.demis, ["@aslan Confirm the pickup time.", "@aslan Summarize the order."]);
          setAsks(chats.bakery, ["@aslan Summarize Demis’s order.", "@aslan What do we still need to know?"]);
        }];
        return ["Demis", facts.order && /3|saturday|works|see you|yes/i.test(text) ? "Perfect, thank you!" : "Thanks for getting back to me!"];
      }
    },
    dario: {
      app: "whatsapp", name: "Dario", info: "last seen today at 9:40",
      messages: [["Dario", "9:36", "I tested the new oven. It runs a little hot."], ["You", "9:38", "Good to know. Are you in tomorrow?"], ["Dario", "9:39", "No, it’s my day off. See you Monday!"]],
      asks: ["@aslan What should I remember?", "@aslan Write a thank-you to Dario."],
      replies: [
        [/thank|reply|write|draft|tell|say/i, () => draft("Thanks for testing the oven. Enjoy your day off!", () => chats.dario)],
        [/remember|oven|when|back|monday|summ|recap|know/i, () => ({ text: "The new oven runs a little hot. Dario is back on Monday.", actions: [{ label: "Tell the team", run: () => send(chats.bakery, "The new oven runs a little hot, so check your bakes early."), done: "Told the team", open: () => chats.bakery }] })]
      ],
      people: (text) => ["Dario", text === "❤️" ? "😊" : /thank|enjoy/i.test(text) ? "Thank you! 😊" : "👍"]
    },

    // Meet
    call: {
      app: "meet", name: "this call",
      asks: ["@aslan What are the next steps?", "@aslan Summarize this call."],
      replies: [
        [/next|step|action|to.?do|tasks\b|who[’']?s doing|review|calendar/i, () => ({
          text: `I created two tasks and booked Thursday at 10 AM. Dario calls the supplier today for 500 boxes. ${quoteStep()}`,
          links: ["tasks", "review"], actions: facts.quote === "You" ? [giveQuote] : []
        })],
        [/screen|present/i, () => shared ? shared.about : "Nobody is sharing a screen. You can share a sample with the share button."],
        [/^(?!\W*(?:who|what|when|why|how|is|are|was|does|did|do|has|will|should)\b).*(?:\bsam\b.*\b(?:take|send|handle|own|do)\b.*|\b(?:give|assign|move)\b.*\bquote\b.*\bsam\b|\b(?:give|assign)\b.*\bsam\b.*\bquote\b)/i, () => facts.quote === "Sam" ? "Sam already has the quote." : {
          text: "Done. Sam will send the quote tomorrow.",
          after: () => { facts.quote = "Sam"; renderPeople(); speakUp("Sam", "Sure, I’ll send it tomorrow."); }
        }],
        [SUM, () => ({ text: callSummary(), actions: [{ label: "Post notes in Slack", run: () => receive(chats.studio, "Aslan", `Notes from the catch-up: ${callSummary()}`), done: "Posted", open: () => chats.studio }] })],
        [/\bsam\b/i, () => facts.quote === "Sam" ? quoteStep() : { text: "Sam doesn’t have a task yet.", actions: [giveQuote] }],
        [/\bdemis\b/i, "Demis doesn’t have a task yet."],
        [/\bdario\b|supplier/i, "Dario calls the supplier today."],
        [/quote|\b(i|me|my)\b/i, (text) => facts.quote === "You" ? { text: quoteStep(), actions: [giveQuote] } : quoteStep() + (/\b(i|me|my)\b/i.test(text) ? " You don’t have a task." : "")],
        [/task|who/i, () => `Dario calls the supplier today. ${quoteStep()}`]
      ]
    }
  };
  // Sample files. A file has lines or a picture (art), and what Aslan says about it.
  const files = {
    checklist: { name: "Opening checklist.pdf", by: "Elon", lines: ["Unlock the front door", "Turn on the lamps", "Fill the mug shelf", "Open the till"], about: "It has four opening steps. The mug shelf can wait until Friday’s delivery." },
    moss: { name: "Moss glaze.jpg", by: "Demis", art: "🌿🥣", about: "It’s a photo of the first bowl in the new moss glaze." },
    note: { name: "Delivery note.pdf", by: "Dario", lines: ["Box 1: plates", "Box 2: vases", "Box 3: bowls", "Box 4: blue mugs, delayed"], about: "It lists four boxes. Box 4, with the blue mugs, is delayed." },
    kiln: { name: "Kiln schedule.xlsx", by: "Demis", lines: ["Kiln 1: full until tomorrow", "Kiln 2, morning: plates", "Kiln 2, from 3 PM: free"], about: "Kiln 1 is full until tomorrow. Kiln 2 is free from 3 PM." },
    rota: { name: "Weekend rota.xlsx", by: "Elon", lines: ["Saturday: Elon", "Sunday: not filled yet"], about: "Elon has Saturday. The Sunday row in the file is still empty." },
    bowls: { name: "Bowl order.xlsx", by: "Sam", lines: ["Bowls ordered: 12", "Bowls counted: 10"], about: "The order was for 12 bowls, and 10 arrived." },
    copy: { name: "Website copy.docx", by: "Elon", lines: ["Title: New this week", "Text: two lines about moss glaze"], about: "The page needs two lines about the moss glaze." },
    prices: { name: "Price list.pdf", by: "You", lines: ["Mug: $18", "Bowl: $24", "Vase: $40"], about: "Mugs are $18, bowls are $24 and vases are $40." },
    mug: { name: "Blue mug.jpg", by: "You", art: "☕️", about: "It’s a photo of a blue mug, which is sold out until Friday." },
    cakes: { name: "Cake prices.pdf", by: "You", lines: ["For 8 guests: $40", "For 12 guests: $55", "For 20 guests: $80"], about: "A cake for 12 guests is $55." },
    lemon: { name: "Lemon cake.jpg", by: "You", art: "🍋🎂", about: "It’s a photo of a lemon birthday cake." },
    quote: { name: "Quote for 40 mugs", by: "You", lines: ["40 mugs at $6: $240", "Delivery: $25", "Total: $265"], about: "It’s the quote: 40 mugs and delivery come to $265." }
  };
  Object.assign(chats.shop, { files: [files.checklist] });
  Object.assign(chats.news, { files: [files.moss] });
  Object.assign(chats.deliveries, { files: [files.note] });
  Object.assign(chats.studio, { files: [files.kiln] });
  Object.assign(chats.weekend, { files: [files.rota] });
  Object.assign(chats.sam, { files: [files.bowls] });
  Object.assign(chats.elon, { files: [files.copy] });
  const emojis = ["😊", "😂", "👍", "🙏", "🎉", "❤️", "👏", "🔥", "👀", "✅", "🍰", "☕️"];

  const giveQuote = { label: "Give Sam the quote", ask: "@aslan Give the quote to Sam." };
  const cakeReply = () => facts.order ? draft("3 PM on Saturday works. See you then!", () => chats.demis) :
    draft("Hi Demis! We’d love to make your cake. How many guests are coming, and which flavor would you like?", () => chats.demis);
  function answer(chat, text) {
    const file = Object.values(files).find(({ name }) => text.includes(name));
    if (file) return { text: file.about };
    const result = chat.replies.find(([pattern]) => pattern.test(text))?.[1];
    if (!result) return { text: `This is a demo, so I only know ${chat.app.kind === "meet" ? "this call" : chat.dm || !chat.id ? "this chat" : "this channel"}. Try “${chat.asks[0]}”` };
    const value = typeof result === "function" ? result(text) : result;
    return typeof value === "string" ? { text: value } : value;
  }

  // Elements
  function make(tag, className, ...children) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    element.append(...children);
    return element;
  }
  function button(className, onclick, ...children) {
    const element = make("button", className, ...children);
    element.type = "button";
    element.onclick = onclick;
    return element;
  }
  function icon(name) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    svg.setAttribute("class", "ic");
    svg.setAttribute("aria-hidden", "true");
    use.setAttribute("href", "#i-" + name);
    svg.append(use);
    return svg;
  }
  function draw(path) {
    const svg = icon("");
    const line = document.createElementNS("http://www.w3.org/2000/svg", "path");
    svg.setAttribute("viewBox", "0 0 24 24");
    line.setAttribute("d", path);
    svg.replaceChildren(line);
    return svg;
  }
  // A button whose visible content is only a symbol.
  function tool(className, label, onclick, ...children) {
    const element = button(className, onclick, ...children);
    element.setAttribute("aria-label", label);
    element.title = label;
    return element;
  }
  const hide = (element) => {
    element.setAttribute("aria-hidden", "true");
    return element;
  };
  function avatar(person) {
    if (person === "Aslan") {
      const image = make("img", "av bot");
      image.src = "./aslan.svg";
      image.alt = "";
      return image;
    }
    if (person !== "You") return hide(make("i", "av portrait " + person.toLowerCase()));
    const cat = find(".cam.you").cloneNode();
    cat.className = "av you";
    return cat;
  }
  const chatAvatar = (chat) => chat.group ? hide(make("span", "av group", icon("people"))) : avatar(chat.name);
  const dots = () => hide(make("span", "dots", make("i"), make("i"), make("i")));
  const group = (element, label) => {
    element.setAttribute("role", "group");
    element.setAttribute("aria-label", label);
    return element;
  };

  // A small menu next to the button that opened it. Only one is open at a time.
  let pop;
  function closePop(refocus = false) {
    if (!pop) return;
    const { box, anchor } = pop;
    pop = null;
    box.remove();
    if (anchor.tagName === "BUTTON") anchor.setAttribute("aria-expanded", "false");
    if (refocus) anchor.focus({ preventScroll: true });
  }
  function popover(anchor, label, nodes, className = "", takeFocus = true) {
    const again = pop?.anchor === anchor;
    closePop();
    if (again && takeFocus) return;
    const scene = anchor.closest(".scene");
    const box = group(make("div", "pop " + className, ...nodes), label);
    scene.append(box);
    pop = { box, anchor };
    if (anchor.tagName === "BUTTON") anchor.setAttribute("aria-expanded", "true");
    const outer = scene.getBoundingClientRect();
    const from = anchor.getBoundingClientRect();
    const below = outer.bottom - from.bottom - 14;
    const above = from.top - outer.top - 14;
    box.style.left = Math.max(8, Math.min(from.left - outer.left, outer.width - box.offsetWidth - 8)) + "px";
    if (box.offsetHeight > below && above > below) {
      box.style.bottom = outer.bottom - from.top + 6 + "px";
      box.style.maxHeight = above + "px";
    } else {
      box.style.top = from.bottom - outer.top + 6 + "px";
      box.style.maxHeight = below + "px";
    }
    box.onfocusout = ({ relatedTarget }) => {
      if (!pointing && relatedTarget && !box.contains(relatedTarget) && relatedTarget !== anchor) closePop();
    };
    if (takeFocus) box.querySelector("button, input")?.focus({ preventScroll: true });
  }
  // One line in a menu. Give checked for a choice that stays on or off.
  function item(label, run, checked, ...before) {
    const element = button("item", () => {
      closePop(true);
      run();
    }, ...before, make("span", "", label));
    if (checked !== undefined) element.setAttribute("aria-pressed", String(checked));
    return element;
  }
  const note = (text) => make("p", "hint", text);
  // Safari never focuses a clicked button. Focus jumps to the demo around it instead, before the click arrives.
  // So while a pointer is down, only its position decides whether the menu closes, and the click tells us the opener.
  let pointing = false;
  let pressed;
  examples.addEventListener("click", ({ target }) => { pressed = target.closest("button"); }, true);
  for (const type of ["pointerup", "pointercancel"]) document.addEventListener(type, () => { pointing = false; }, true);
  document.addEventListener("pointerdown", ({ target }) => {
    pointing = true;
    if (pop && !pop.box.contains(target) && !pop.anchor.contains(target)) closePop();
  }, true);

  // A card or full view over one app. The app behind it can't be used until it closes.
  let layer;
  function closeLayer(refocus = true) {
    if (!layer) return;
    const { box, scene, opener, onclose } = layer;
    layer = null;
    box.remove();
    [...scene.children].forEach((child) => { child.inert = false; });
    onclose?.();
    if (refocus && opener?.isConnected) opener.focus({ preventScroll: true });
  }
  function openLayer(scene, className, label, nodes, onclose) {
    closePop();
    closeLayer(false);
    const opener = pressed?.isConnected ? pressed : document.activeElement;
    const box = make("div", "layer " + className, ...nodes);
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-label", label);
    [...scene.children].forEach((child) => { child.inert = true; });
    scene.append(box);
    layer = { box, scene, opener, onclose };
    box.querySelector("input, button")?.focus({ preventScroll: true });
    return box;
  }
  const closeButton = () => tool("close", "Close", () => closeLayer(), draw("M6 6l12 12M18 6L6 18"));
  const card = (app, title, ...nodes) => openLayer(app.scene.querySelector(".scene"), "", title,
    [make("div", "card", make("div", "card-head", make("b", "", title), closeButton()), ...nodes)]);
  examples.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (pop) closePop(true);
    else if (layer) closeLayer();
  });

  // In-app work samples. Opening a calendar link never leaves the fictional workspace.
  const outcomes = {
    plan: {
      label: "Project plan", title: "Mug collection launch",
      subtitle: "Feb 26 · 250 blue mugs and 250 moss mugs",
      rows: () => [
        ["Feb 4 · Dario", "Approve 500 boxes at $1.20 each or less, including delivery."],
        ["Feb 8 · Sam", "Test both glazes and check a fired sample against the box insert."],
        ["Feb 19 · Sam", "After the fit test, fire five batches of 100 mugs and inspect each batch."],
        ["Feb 26 · Elon", "Publish photos and open orders once the stock count is confirmed."]
      ]
    },
    invite: {
      label: "Calendar invite", title: "Mug packaging call",
      subtitle: "Tuesday, Feb 2 · 3:00–3:30 PM",
      guests: "You, Maya (packaging supplier) and Elon",
      agenda: "Confirm insert size, price for 500 boxes including delivery, and sample timing."
    },
    tasks: {
      label: "View tasks", title: "Packaging tasks", subtitle: "Due before Thursday’s review",
      rows: () => [
        ["Today · Dario", "Call the supplier for a written quote on 500 boxes, including freight and sample delivery."],
        [`Tomorrow · ${facts.quote}`, "Check the total against the $600 budget and send the quote to the team."]
      ]
    },
    review: {
      label: "Thursday review", title: "Packaging decision",
      subtitle: "Thursday, Feb 4 · 10:00–10:20 AM",
      guests: "You, Dario, Sam and Demis",
      agenda: "Review the quote against $600. Approve the sample if it can arrive by Feb 8, or choose a backup supplier."
    }
  };
  const completed = new Set();
  function showOutcome(app, id) {
    const detail = outcomes[id];
    const content = make("div", "work-sample", make("b", "work-date", detail.subtitle));
    if (detail.rows) {
      detail.rows().forEach(([heading, text], index) => {
        const line = make("div", "", make("b", "", heading), make("div", "", text));
        if (id === "tasks") {
          const check = make("input");
          check.type = "checkbox";
          check.checked = completed.has(index);
          check.onchange = () => check.checked ? completed.add(index) : completed.delete(index);
          content.append(make("label", "work-row", check, line));
        } else content.append(make("div", "work-row", line));
      });
    } else {
      const meeting = button("wide", () => {
        const lobby = make("div", "work-lobby", make("b", "", "Google Meet · Demo"),
          make("div", "", detail.title), make("div", "", detail.subtitle),
          make("small", "", "Preview only. No camera or microphone is in use."));
        const back = button("wide", () => {
          content.replaceChildren(...eventNodes);
          meeting.focus({ preventScroll: true });
        }, "Back to event");
        content.replaceChildren(lobby, back);
        back.focus({ preventScroll: true });
      }, "Open Meet link");
      meeting.dataset.outcome = "meeting";
      content.append(make("div", "work-row", make("b", "", "Guests"), detail.guests),
        make("div", "work-row", make("b", "", "Agenda"), detail.agenda), meeting);
      const eventNodes = [...content.children];
    }
    card(app, detail.title, content).classList.add("work-preview");
  }

  // Files
  const glyph = (file) => hide(make("span", "glyph", file.art || (file.name.endsWith("xlsx") ? "📊" : "📄")));
  const page = (file) => file.art ? hide(make("div", "art", file.art)) : make("div", "page", make("b", "", file.name), ...file.lines.map((line) => make("div", "", line)));
  function preview(chat, file) {
    card(chat.app, file.name, page(file), button("wide", () => {
      closeLayer(false);
      openChat(chat, true);
      submit(chat, `@aslan What’s in ${file.name}?`);
    }, "Ask Aslan about this file"));
  }
  const chip = (chat, file) => button("chip", () => preview(chat, file), glyph(file), make("span", "", make("b", "", file.name), make("small", "", `Shared by ${file.by}`)));
  function attach(chat, file) {
    (chat.files ||= []).includes(file) || chat.files.push(file);
    post(chat, "You", [chip(chat, file)]);
    latest(chat, "You", file.name);
    moveUp(chat);
    say(chat.app.scene, `You shared ${file.name}.`);
    if (chat.dm || (!chat.id && !chat.group)) receive(chat, chat.name, chat === chats.aslan ? file.about : "Got it, thanks!");
  }

  // Messages, for search
  const messages = (chat) => [...chat.log.children].filter((element) => element.matches(".msg, .bubble")).map((element) => ({
    chat, element,
    person: element.dataset.person || element.querySelector("b")?.textContent || "You",
    text: element.querySelector(".text, time + div")?.textContent || ""
  }));
  function showMessage({ chat, element }) {
    openChat(chat, true);
    const { log } = chat;
    log.scrollTop += element.getBoundingClientRect().top - log.getBoundingClientRect().top - log.clientHeight / 3;
    element.classList.add("found");
    setTimeout(() => element.classList.remove("found"), 2600);
  }
  const result = (title, text, run, ...before) => button("item found-item", () => {
    closePop();
    closeLayer(false);
    run();
  }, ...before, make("span", "", make("b", "", title), make("small", "", text)));

  // Everything typed or heard is added as text, never as HTML.
  const withMentions = (text) => text.split(/(^|[^\w])(@aslan\b)/i).map((part, i) => i % 3 === 2 ? make("span", "mention", part) : part);
  // Supports the marks the formatting buttons add: *bold*, _italic_, ~strike~ and [text](link).
  function formatted(text) {
    const mark = /(^|[\s(*_~“])(?:([*_~])(\S|\S.*?\S)\2(?=$|[\s).,!?:;*_~”])|\[([^\]]+)\]\(([^)\s]+)\))/.exec(text);
    if (!mark) return withMentions(text);
    const [whole, before, sign, inner, label, href] = mark;
    const node = sign ? make({ "*": "strong", _: "em", "~": "s" }[sign], sign === "_" ? "slanted" : "", ...formatted(inner)) :
      button("link", (event) => popover(event.currentTarget, "Link", [make("b", "", href), note("Links don’t open in this demo.")]), label);
    return [...withMentions(text.slice(0, mark.index) + before), node, ...formatted(text.slice(mark.index + whole.length))];
  }
  function reactions(labels) {
    return make("div", "react", ...labels.map((label, i) => {
      const [emoji, count] = label.split(" ");
      const total = make("span", "", count);
      const element = button("", () => {
        const on = element.getAttribute("aria-pressed") !== "true";
        element.setAttribute("aria-pressed", String(on));
        total.textContent = Number(total.textContent) + (on ? 1 : -1);
      }, emoji + " ", total);
      element.setAttribute("aria-pressed", String(!i));
      return element;
    }));
  }

  const dayJump = (chat) => make("div", "day", button("", (event) => popover(event.currentTarget, "Jump to", [
    item("First message", () => { chat.log.scrollTop = 0; }),
    item("Latest message", () => toEnd(chat))
  ]), "Today ⌄"));

  // Each app shows one chat at a time. Every chat keeps its own log and unsent draft.
  const apps = {};
  const times = { slack: "9:45 AM", whatsapp: "10:26", meet: "2:17 PM" };
  scenes.forEach((scene) => {
    const kind = scene.className;
    apps[kind] = { kind, scene, field: scene.querySelector("textarea"), chats: [] };
  });
  for (const chat of Object.values(chats)) {
    chat.app = apps[chat.app];
    chat.name ||= "#" + chat.id;
    chat.unread ||= 0;
    chat.draft = chat.suggested = chat.asks[0];
    chat.app.chats.push(chat);
    chat.app.active ||= chat;
    const first = chat.app.scene.querySelector("[role=log]");
    chat.log = chat.app.active === chat ? first : first.cloneNode();
    if (chat.log === first) {
      first.querySelector(".day")?.replaceWith(dayJump(chat));
      continue;
    }
    chat.log.hidden = true;
    chat.log.setAttribute("aria-label", "Messages in " + chat.name.replace("#", ""));
    chat.app.chats.at(-2).log.after(chat.log);
    chat.log.append(chat.app.kind === "slack" ? dayJump(chat) : make("div", "wa-day", "Today"));
  }

  // Adds one message to a chat and returns the element that holds its text.
  function post(chat, person, content, time = times[chat.app.kind]) {
    const clock = make("time", "", time);
    const body = make("div", "text", ...content);
    const name = make("b", "", person);
    const alone = person === "Aslan" && !chat.group && chat !== chats.aslan;
    if (chat.app.kind === "slack") {
      const badge = person === "Aslan" ? [make("small", "app", "APP"), " "] : [];
      const seen = alone && chat.dm ? [make("small", "private", "Only visible to you")] : [];
      chat.log.append(make("div", "msg", avatar(person), make("div", "", ...seen, name, " ", ...badge, clock, body)));
    } else if (chat.app.kind === "whatsapp") {
      if (person === "You") clock.append(" ", make("i", "", "✓✓"));
      name.className = "from" + (person === "Aslan" ? " bot" : person === "Elon" ? " elon-name" : "");
      if (alone) name.append(make("small", "private", " · Only visible to you"));
      const from = person === "You" ? [make("span", "spoken", "You: ")] : chat.group || alone ? [name] : [];
      chat.log.append(make("div", "bubble " + (person === "You" ? "out" : "in"), ...from, body, clock));
    } else chat.log.append(make("div", "", name, " ", clock, body));
    chat.log.lastElementChild.dataset.person = person;
    toEnd(chat);
    return body;
  }
  function toEnd(chat) { chat.log.scrollTop = chat.log.scrollHeight; }
  // Shows the newest message in the WhatsApp list. Only you see Aslan's answers in a one-to-one chat.
  function latest(chat, person, text, time = times[chat.app.kind]) {
    if (!chat.preview || (person === "Aslan" && !chat.group)) return;
    chat.preview.textContent = (person === "You" || chat.group ? person + ": " : "") + text;
    chat.clock.textContent = time;
  }
  function moveUp(chat) {
    if (chat.preview && !chat.row.contains(document.activeElement)) chat.row.parentElement.prepend(chat.row);
  }
  for (const chat of Object.values(chats)) {
    for (const [person, time, text, reacts] of chat.messages || []) {
      const body = post(chat, person, [text], time);
      if (reacts) body.after(reactions(reacts));
    }
  }
  examples.querySelectorAll(".react").forEach((list) => {
    if (list.querySelector("button")) return;
    list.replaceWith(reactions([...list.children].map((item) => item.textContent)));
  });

  // Newest first, for Slack's Activity view.
  const activity = ["deliveries", "elon", "sam", "studio"].map((key) => {
    const [person, , text] = chats[key].messages.at(-1);
    return { chat: chats[key], person, text };
  });

  function submit(chat, text) {
    post(chat, "You", formatted(text));
    latest(chat, "You", text);
    moveUp(chat);
    if (chat === chats.aslan || /(^|[^\w])@aslan\b/i.test(text)) {
      say(chat.app.scene, "Simulated reply from Aslan. Try another message.");
      reply(chat, text.replace(/@aslan\b/i, ""));
    } else if (!respond(chat, text)) say(chat.app.scene, "Include @aslan in your message to get a reply.");
  }
  // Sends a message as you, from an action in any chat.
  function send(chat, text) {
    post(chat, "You", [text]);
    latest(chat, "You", text);
    moveUp(chat);
    respond(chat, text);
  }
  function respond(chat, text) {
    const response = chat.people?.(text);
    if (!response) return false;
    receive(chat, ...response);
    return true;
  }
  // Someone types for a moment, then their message arrives.
  function receive(chat, person, text, after) {
    const body = post(chat, person, [dots()]);
    chat.typing = person;
    if (chat.app.active === chat) renderHead(chat.app);
    setTimeout(() => {
      body.replaceChildren(text);
      chat.typing = "";
      activity.unshift({ chat, person, text });
      latest(chat, person, text);
      moveUp(chat);
      after?.();
      if (chat.app.active === chat) renderHead(chat.app);
      else {
        chat.unread++;
        say(chat.app.scene, `New message from ${person} in ${chat.name.replace("#", "")}.`);
      }
      renderRows(chat.app);
      toEnd(chat);
    }, 1400);
  }
  function reply(chat, text, caption) {
    const { scene } = chat.app;
    const body = post(chat, "Aslan", [dots()]);
    const wait = chat === chats.call ? inCall : setTimeout;
    wait(() => {
      const result = answer(chat, text);
      body.replaceChildren(result.text);
      latest(chat, "Aslan", result.text);
      if (result.links) {
        const row = make("div", "acts");
        for (const id of result.links) {
          const link = button("", () => showOutcome(chat.app, id), outcomes[id].label);
          link.dataset.outcome = id;
          row.append(link);
        }
        body.parentElement.append(row);
      }
      if (result.actions?.length) body.parentElement.append(actionRow(chat, result.actions));
      if (caption) {
        addCaption("Aslan", result.text);
        say(scene, micWanted ? "Simulated reply from Aslan. Still listening." : "Simulated reply from Aslan. The microphone is off.");
      }
      suggest(chat);
      toEnd(chat);
      result.after?.();
    }, 1100, () => body.parentElement.remove());
  }
  function actionRow(chat, actions) {
    const row = make("div", "acts");
    const finish = (text, open) => {
      row.replaceChildren(make("span", "done", "✓ " + text));
      if (open && open() !== chat) row.append(button("", () => openChat(open(), true), `Open ${open().name}${open().id || open().group ? "" : "’s chat"}`));
      // The button that had focus is gone. Keep keyboard users in place.
      (row.querySelector("button") || chat.log).focus({ preventScroll: true });
      toEnd(chat);
    };
    row.append(...actions.map((action) => button("", () => {
      if (action.go) openChat(action.go(), true);
      else if (action.ask) {
        row.remove();
        chat.log.focus({ preventScroll: true });
        submit(chat, action.ask);
      } else if (action.stale?.()) finish("Already done");
      else {
        action.run();
        if (action.done) finish(action.done, action.open);
      }
    }, action.label)));
    return row;
  }

  // Composers
  function resize(field) {
    field.style.height = "auto";
    field.style.height = field.scrollHeight + "px";
    const empty = !field.value.trim();
    const send = field.form.querySelector("[type=submit]");
    // An empty WhatsApp message turns the send button into a voice message button.
    const voice = field === apps.whatsapp.field;
    send.disabled = empty && !voice;
    if (!voice) return;
    send.classList.toggle("empty", empty);
    send.setAttribute("aria-label", empty ? "Record a voice message" : "Send message");
  }
  function setDraft(chat, text) {
    chat.draft = text;
    if (chat.app.active !== chat) return;
    chat.app.field.value = text;
    resize(chat.app.field);
  }
  function suggest(chat) {
    if (chat.draft && chat.draft !== chat.suggested) return;
    chat.asks.push(chat.asks.shift());
    chat.suggested = chat.asks[0];
    setDraft(chat, chat.suggested);
  }
  // Offers new questions once the conversation has moved on, without touching what someone typed.
  function setAsks(chat, asks) {
    const untouched = !chat.draft || chat.draft === chat.suggested;
    chat.asks = asks;
    chat.suggested = asks[0];
    if (untouched) setDraft(chat, asks[0]);
  }
  const say = (scene, text, error = false) => {
    const status = scene.querySelector("[role=status]");
    status.classList.toggle("mic-error", error);
    status.textContent = text;
  };
  Object.values(apps).forEach((app) => {
    const { field } = app;
    setDraft(app.active, app.active.draft);
    field.oninput = () => {
      app.active.draft = field.value;
      resize(field);
    };
    field.onkeydown = (event) => {
      if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
      event.preventDefault();
      if (field.value.trim()) field.form.requestSubmit();
    };
    field.form.onsubmit = (event) => {
      event.preventDefault();
      const text = field.value.trim();
      if (!text) {
        if (app.kind === "whatsapp") record(app.active);
        return;
      }
      setDraft(app.active, "");
      field.focus({ preventScroll: true });
      submit(app.active, text);
    };
    new ResizeObserver(() => {
      resize(field);
      toEnd(app.active);
    }).observe(app.scene);
  });
  function insert(field, text) {
    field.focus({ preventScroll: true });
    if (field.value.length - (field.selectionEnd - field.selectionStart) + text.length > field.maxLength) return;
    field.setRangeText(text, field.selectionStart, field.selectionEnd, "end");
    field.oninput();
  }
  find(".insert-mention").onclick = () => {
    const { field } = apps.slack;
    insert(field, (/\S$/.test(field.value.slice(0, field.selectionStart)) ? " " : "") + "@aslan ");
  };
  const emojiButton = (field) => tool("tool", "Insert emoji", (event) => popover(event.currentTarget, "Emoji",
    emojis.map((emoji) => button("", () => {
      closePop();
      insert(field, emoji);
    }, emoji)), "emoji"), icon("smile"));
  const attachButton = (app, choices) => tool("tool", "Attach a file", (event) => popover(event.currentTarget, "Attach a file", [
    ...choices.map((file) => item(file.name, () => attach(app.active, file), undefined, glyph(file))),
    note("Sample files only. Your own files aren’t used.")
  ]), icon("plus"));

  // Slack formatting. Marks go around the selected text, or around a placeholder to type over.
  const slackField = apps.slack.field;
  function mark(sign, sample, end = sign) {
    const { selectionStart: start, selectionEnd: stop, value, maxLength } = slackField;
    slackField.focus({ preventScroll: true });
    const text = value.slice(start, stop) || sample;
    const wrapped = value.slice(start - sign.length, start) === sign && value.slice(stop, stop + end.length) === end;
    if (wrapped && stop > start) {
      slackField.setRangeText(text, start - sign.length, stop + end.length, "select");
    } else {
      const gap = start === stop && /\S$/.test(value.slice(0, start)) ? " " : "";
      if (value.length + (gap + sign + sample + end).length > maxLength) return;
      slackField.setRangeText(gap + sign + text + end, start, stop, "end");
      const from = start + gap.length + sign.length;
      slackField.setSelectionRange(from, from + text.length);
    }
    slackField.oninput();
  }
  function bullets() {
    const { value } = slackField;
    slackField.focus({ preventScroll: true });
    const rows = value.split("\n");
    const next = rows.every((row) => row.startsWith("• ")) ? rows.map((row) => row.slice(2)) : rows.map((row) => row.startsWith("• ") ? row : "• " + row);
    if (next.join("\n").length > slackField.maxLength) return;
    slackField.value = next.join("\n");
    slackField.oninput();
  }
  const format = find(".format");
  format.removeAttribute("aria-hidden");
  group(format, "Formatting").replaceChildren(
    tool("", "Bold", () => mark("*", "bold text"), make("b", "", "B")),
    tool("", "Italic", () => mark("_", "italic text"), make("i", "", "I")),
    tool("", "Strikethrough", () => mark("~", "crossed out"), make("s", "", "S")),
    tool("", "Link", () => mark("[", "our shop", "](juniper.example)"), draw("M10 14a4 4 0 006 0l3-3a4 4 0 00-6-6l-1 1M14 10a4 4 0 00-6 0l-3 3a4 4 0 006 6l1-1")),
    tool("", "Bulleted list", bullets, draw("M9 6h11M9 12h11M9 18h11M4 6v.01M4 12v.01M4 18v.01")));
  slackField.addEventListener("keydown", (event) => {
    const sign = (event.metaKey || event.ctrlKey) && { b: ["*", "bold text"], i: ["_", "italic text"] }[event.key];
    if (!sign) return;
    event.preventDefault();
    mark(...sign);
  });
  const showFormat = tool("tool", "Formatting", () => {
    format.hidden = !format.hidden;
    showFormat.setAttribute("aria-pressed", String(!format.hidden));
    toEnd(apps.slack.active);
  }, "Aa");
  showFormat.setAttribute("aria-pressed", "true");
  [...find(".tools").children].slice(0, 3).forEach((drawn, i) => drawn.replaceWith([
    attachButton(apps.slack, [files.prices, files.mug]), showFormat, emojiButton(slackField)][i]));
  [...find(".wa-compose > div").children].slice(0, 2).forEach((drawn, i) => drawn.replaceWith([
    attachButton(apps.whatsapp, [files.lemon, files.cakes]), emojiButton(apps.whatsapp.field)][i]));

  // WhatsApp voice messages. Nothing is recorded: the clock runs, and a sample is sent.
  let stopRecording;
  const sampleVoice = "We can bake one more cake this week.";
  function record(chat) {
    stopRecording?.();
    const { form } = chat.app.field;
    const clock = make("time", "", "0:00");
    let seconds = 0;
    const timer = setInterval(() => { clock.textContent = "0:" + String(Math.min(++seconds, 59)).padStart(2, "0"); }, 1000);
    const bar = make("div", "recording",
      tool("tool", "Delete recording", () => finish(false), draw("M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13")),
      hide(make("i", "dot")), clock, make("span", "", "Sample. Your microphone is off."),
      tool("send", "Send voice message", () => finish(true), icon("send")));
    const done = () => {
      clearInterval(timer);
      bar.remove();
      form.firstElementChild.hidden = false;
      stopRecording = null;
      resize(chat.app.field);
    };
    const finish = (sent) => {
      const length = clock.textContent === "0:00" ? "0:01" : clock.textContent;
      done();
      form.querySelector("[type=submit]").focus({ preventScroll: true });
      if (!sent) return say(chat.app.scene, "Recording deleted.");
      post(chat, "You", [voiceNote(length)]);
      latest(chat, "You", "🎤 Voice message");
      moveUp(chat);
      if (!chat.group) receive(chat, chat.name, "Thanks, I’ll listen now.");
    };
    form.firstElementChild.hidden = true;
    form.append(bar);
    stopRecording = done;
    bar.lastElementChild.focus({ preventScroll: true });
    say(chat.app.scene, "Recording a sample. Your microphone is off.");
  }
  function voiceNote(length) {
    const words = make("small", "", `“${sampleVoice}”`);
    words.hidden = true;
    let timer;
    const play = tool("", "Play voice message", () => {
      const playing = box.classList.toggle("playing");
      clearTimeout(timer);
      play.textContent = playing ? "Ⅱ" : "▶";
      play.setAttribute("aria-label", playing ? "Pause voice message" : "Play voice message");
      words.hidden = false;
      toEnd(apps.whatsapp.active);
      if (playing) timer = setTimeout(() => play.click(), 3000);
    }, "▶");
    const box = make("div", "voice", play, hide(make("span", "wave", make("i"))), make("time", "", length), words);
    return box;
  }

  // Moving between chats
  function openChat(chat, fromAction = false) {
    const { app } = chat;
    const tab = scenes.indexOf(app.scene);
    closeLayers();
    if (app.active !== chat) {
      app.active.log.hidden = true;
      chat.log.hidden = false;
      app.active = chat;
      const label = chat.name.replace("#", "");
      app.field.placeholder = app.kind === "slack" ? "Message " + chat.name : "Type a message";
      app.field.setAttribute("aria-label", "Message " + label);
      setDraft(chat, chat.draft);
    }
    if (app.kind === "slack") {
      last[chat.dm ? "dm" : "channel"] = chat;
      slackSearch.value = "";
      showView();
    } else if (app.kind === "whatsapp") showWaView("chats");
    chat.unread = 0;
    chat.bold = false;
    const fromList = chat.row === document.activeElement;
    showList(false);
    showExample(tab);
    showUrl();
    renderHead(app);
    renderRows(app);
    toEnd(chat);
    // The button that was pressed may be out of sight now. Otherwise focus stays where it is.
    if (fromAction || (fromList && getComputedStyle(chat.row).visibility === "hidden")) chat.log.focus({ preventScroll: true });
  }
  function closeLayers() {
    closePop();
    closeLayer(false);
    stopRecording?.();
  }
  function showUrl() {
    const app = apps[scenes[active].className];
    find("#example-url").textContent = app.kind === "slack" ? "app.slack.com/client/" + app.active.id : tabs[active].dataset.url;
  }
  function renderHead(app) {
    const chat = app.active;
    if (app.kind === "slack") {
      const [title, members] = find(".slack-head").children;
      title.textContent = chat.dm ? chat.name : "# " + chat.id;
      members.hidden = !!chat.dm;
      if (chat.members) members.lastChild.textContent = chat.members;
      renderTabs();
    } else if (app.kind === "whatsapp") {
      find(".wa-head .av").replaceWith(chatAvatar(chat));
      find(".wa-head b").textContent = chat.name;
      find(".wa-head small").textContent = chat.typing ? (chat.group ? chat.typing + " is " : "") + "typing…" : chat.info;
    }
  }
  function renderRows(app) {
    for (const chat of app.chats) {
      if (!chat.row) return;
      chat.row.setAttribute("aria-current", String(chat === app.active));
      chat.row.classList.toggle("unread", !!(chat.unread || chat.bold));
      chat.row.classList.toggle("muted", !!chat.muted);
      if (app.kind === "slack") chat.row.hidden = closed[chat.dm ? "dm" : "channel"] && chat !== app.active && !chat.unread;
      chat.badge.hidden = !chat.unread;
      chat.badge.firstChild.textContent = chat.unread;
    }
    if (app.kind === "whatsapp") {
      const unread = app.chats.reduce((sum, chat) => sum + chat.unread, 0);
      backCount.textContent = unread || "";
      back.setAttribute("aria-label", unread ? `Back to chats, ${unread} unread` : "Back to chats");
      filterRows();
    }
  }
  const badge = () => make("u", "", "", make("span", "spoken", " unread"));

  // Slack sidebar
  const closed = { channel: false, dm: false };
  function section(kind, name) {
    const element = button("side-title", () => {
      closed[kind] = !closed[kind];
      element.setAttribute("aria-expanded", String(!closed[kind]));
      renderRows(apps.slack);
    }, hide(make("i", "", "▾")), " " + name);
    element.setAttribute("aria-expanded", "true");
    return element;
  }
  const side = find(".slack-side");
  const slackRow = (chat) => {
    chat.badge = badge();
    chat.badge.prepend("0");
    return chat.row = button("chan", () => openChat(chat), chat.dm ? avatar(chat.name) : hide(make("i", "", "#")), make("span", "", chat.dm ? chat.name : chat.id), chat.badge);
  };
  side.removeAttribute("aria-hidden");
  side.setAttribute("role", "group");
  side.setAttribute("aria-label", "Channels and direct messages");
  const channelOrder = ["news", "deliveries", "shop", "studio", "weekend"].map((key) => chats[key]);
  const workspace = button("workspace", (event) => openWorkspace(event.currentTarget), "Juniper Pottery ", hide(make("small", "", "⌄")));
  side.replaceChildren(workspace,
    section("channel", "Channels"), ...channelOrder.map(slackRow),
    section("dm", "Direct messages"), ...apps.slack.chats.filter((chat) => chat.dm).map(slackRow));
  function markRead(app) {
    app.chats.forEach((chat) => { chat.unread = 0; chat.bold = false; });
    renderRows(app);
    say(app.scene, "Everything is marked as read.");
  }
  let away = false;
  function openWorkspace(anchor) {
    popover(anchor, "Juniper Pottery", [
      item("Activity", () => showView("activity")),
      item("All files", () => showView("files")),
      item("Mark all as read", () => markRead(apps.slack)),
      item("Set yourself as away", () => {
        away = !away;
        logo.classList.toggle("away", away);
        say(apps.slack.scene, away ? "You’re away." : "You’re active.");
      }, away)
    ]);
  }

  // Slack rail
  const last = { channel: chats.shop, dm: chats.sam };
  const railBox = find(".slack-rail");
  const logo = tool("logo", "Juniper Pottery menu", () => openWorkspace(logo), "JP");
  const railItem = (name, label, onclick) => button("", onclick, icon(name), label);
  const rail = {
    channel: railItem("home", "Home", () => openChat(last.channel)),
    dm: railItem("chat", "DMs", () => openChat(last.dm)),
    activity: railItem("bell", "Activity", () => showView("activity")),
    files: railItem("file", "Files", () => showView("files"))
  };
  railBox.removeAttribute("aria-hidden");
  group(railBox, "Slack").replaceChildren(logo, ...Object.values(rail));

  // Slack's main area shows messages, another tab of the same chat, or a view from the rail.
  const slackMain = find(".slack-main");
  const view = make("div", "slack-view");
  view.hidden = true;
  slackMain.append(view);
  let tabName = "Messages";
  const fileRows = (list) => list.map(({ chat, file }) => {
    const row = chip(chat, file);
    row.querySelector("small").textContent = chat.dm ? `Shared by ${file.by}` : `${file.by} in ${chat.name}`;
    return row;
  });
  const filesOf = (list) => list.flatMap((chat) => (chat.files || []).map((file) => ({ chat, file })));
  function showView(name = "", tab = "Messages") {
    const chat = apps.slack.active;
    const full = name === "activity" || name === "files";
    tabName = tab;
    view.hidden = !name;
    slackMain.dataset.view = name && (full ? "full" : "tab");
    for (const [key, element] of Object.entries(rail)) {
      const on = full ? key === name : key === (chat.dm ? "dm" : "channel");
      element.classList.toggle("on", on);
      element.setAttribute("aria-pressed", String(on));
    }
    renderTabs();
    if (!name) {
      view.replaceChildren();
      resize(slackField);
      toEnd(chat);
      return;
    }
    const title = full ? [make("div", "view-title", make("b", "", name === "files" ? "All files" : "Activity"), tool("close", "Close", () => {
      showView();
      chat.log.focus({ preventScroll: true });
    }, draw("M6 6l12 12M18 6L6 18")))] : [];
    if (name === "activity") view.replaceChildren(...title, ...activity.slice(0, 8).map(({ chat: from, person, text }) =>
      result(from.dm ? person : `${person} in ${from.name}`, text, () => openChat(from, true), avatar(person))));
    else if (name === "files") view.replaceChildren(...title, ...fileRows(filesOf(apps.slack.chats)));
    else if (tab === "Files") {
      const list = fileRows(filesOf([chat]));
      view.replaceChildren(...(list.length ? list : [note("No files here yet. Use + below a message to share one.")]));
    } else if (tab === "Pinned") {
      const first = messages(chat)[0];
      view.replaceChildren(result(first.person, first.text, () => showMessage(first), avatar(first.person)));
    } else {
      const text = make("textarea");
      text.value = chat.canvas || "";
      text.maxLength = 600;
      text.placeholder = "Write notes for everyone here";
      text.setAttribute("aria-label", "Canvas notes");
      text.oninput = () => { chat.canvas = text.value; };
      view.replaceChildren(text);
    }
    view.scrollTop = 0;
  }
  const slackTabs = find(".slack-tabs");
  slackTabs.removeAttribute("aria-hidden");
  group(slackTabs, "Chat tabs");
  function renderTabs() {
    const chat = apps.slack.active;
    const names = ["Messages", "Files", ...(chat.tabs || [])];
    const key = chat.id + names.join();
    if (slackTabs.dataset.key !== key) {
      slackTabs.dataset.key = key;
      const more = ["Pinned", "Canvas"].filter((name) => !names.includes(name));
      slackTabs.replaceChildren(...names.map((name) => button("", () => showView(name === "Messages" ? "" : "tab", name), name)));
      if (more.length) slackTabs.append(tool("", "Add a tab", (event) => popover(event.currentTarget, "Add a tab", more.map((name) =>
        item(name === "Pinned" ? "Pinned message" : "Canvas for notes", () => {
          (chat.tabs ||= []).push(name);
          showView("tab", name);
          [...slackTabs.children].find((element) => element.textContent === name).focus({ preventScroll: true });
        }))), "+"));
    }
    [...slackTabs.children].slice(0, names.length).forEach((element) => element.setAttribute("aria-pressed", String(element.textContent === tabName)));
  }

  // Slack members and search
  const drawnMembers = find(".slack-head > span");
  const members = tool("members", "Members", () => {
    const chat = apps.slack.active;
    const known = [["Aslan", chats.aslan], ["Sam", chats.sam], ["Elon", chats.elon], ["Demis"], ["You"]].slice(0, chat.members);
    const others = chat.members - known.length;
    popover(members, "Members", [
      ...known.map(([name, dm]) => dm ? item(`Message ${name}`, () => openChat(dm, true), undefined, avatar(name)) : make("div", "item", avatar(name), make("span", "", name))),
      ...(others ? [note(`And ${others} more`)] : [])
    ]);
  }, ...drawnMembers.childNodes);
  drawnMembers.replaceWith(members);
  const slackSearch = make("input");
  slackSearch.type = "search";
  slackSearch.placeholder = "Search Juniper Pottery";
  slackSearch.setAttribute("aria-label", "Search Juniper Pottery");
  function searchSlack() {
    const words = slackSearch.value.trim().toLowerCase();
    if (!words) return closePop();
    const has = (text) => text.toLowerCase().includes(words);
    const found = [
      ...apps.slack.chats.filter((chat) => has(chat.name)).map((chat) => result(chat.name, chat.dm ? "Direct message" : "Channel", () => openChat(chat, true))),
      ...filesOf(apps.slack.chats).filter(({ file }) => has(file.name)).map(({ chat, file }) => result(file.name, `File in ${chat.name}`, () => preview(chat, file))),
      ...apps.slack.chats.flatMap(messages).filter(({ text }) => has(text)).map((message) => result(`${message.person} in ${message.chat.name}`, message.text, () => showMessage(message)))
    ].slice(0, 8);
    closePop();
    popover(slackSearch, "Search results", found.length ? found : [note("No results. Try “mug” or “kiln”.")], "results", false);
    say(apps.slack.scene, `${found.length} ${found.length === 1 ? "result" : "results"}`);
  }
  slackSearch.oninput = searchSlack;
  slackSearch.onfocus = () => { if (pop?.anchor !== slackSearch) searchSlack(); };
  slackSearch.onkeydown = (event) => {
    if (event.key === "Enter") pop?.box.querySelector("button")?.click();
    if (event.key === "ArrowDown" && pop) {
      event.preventDefault();
      pop.box.querySelector("button")?.focus({ preventScroll: true });
    }
  };
  const slackTop = find(".slack-top");
  slackTop.removeAttribute("aria-hidden");
  slackTop.replaceChildren(make("label", "", icon("search"), slackSearch));

  // WhatsApp list, search and filters
  const list = find(".wa-list");
  const waScene = apps.whatsapp.scene.querySelector(".scene");
  const search = make("input");
  search.type = "search";
  search.placeholder = "Search chats";
  search.setAttribute("aria-label", "Search chats");
  let filter = "All";
  let kept = new Set(); // Unread chats stay listed after you open them, until you choose a filter again.
  const pills = ["All", "Unread", "Groups"].map((name) => {
    const pill = button("", () => {
      filter = name;
      kept = new Set(apps.whatsapp.chats.filter((chat) => chat.unread));
      pills.forEach((other) => other.setAttribute("aria-pressed", String(other === pill)));
      filterRows();
    }, name);
    pill.setAttribute("aria-pressed", String(name === filter));
    return pill;
  });
  const noChats = make("p", "no-chats", "No chats found.");
  const rows = make("div", "rows", ...apps.whatsapp.chats.map((chat) => {
    chat.badge = badge();
    chat.badge.prepend("0");
    chat.preview = make("span");
    chat.clock = make("time");
    return chat.row = button("row", () => openChat(chat), chatAvatar(chat), make("span", "who", make("b", "", chat.name), chat.clock, chat.preview, chat.badge));
  }));
  latest(chats.pottery, "Elon", "I can join at 3.", "10:24");
  for (const chat of apps.whatsapp.chats) {
    const [person, time, text] = chat.messages?.at(-1) || [];
    if (person) latest(chat, person, text, time);
  }
  function filterRows() {
    const words = search.value.trim().toLowerCase();
    let shown = 0;
    for (const chat of apps.whatsapp.chats) {
      if (!chat.row) continue;
      const inFilter = filter === "All" || (filter === "Groups" ? chat.group : chat.unread || kept.has(chat));
      const matches = !words || (chat.name + " " + chat.log.textContent).toLowerCase().includes(words);
      chat.row.hidden = !(inFilter && matches);
      if (!chat.row.hidden) shown++;
    }
    noChats.hidden = shown > 0;
    noChats.textContent = filter === "Unread" && !words ? "No unread chats." : "No chats found.";
  }
  search.oninput = filterRows;
  list.removeAttribute("aria-hidden");
  list.setAttribute("role", "group");
  list.setAttribute("aria-label", "Chats");
  const newChat = tool("tool", "New chat", () => popover(newChat, "New chat",
    apps.whatsapp.chats.map((chat) => item(chat.name, () => openChat(chat, true), undefined, chatAvatar(chat)))), icon("plus"));
  const listMenu = tool("tool", "WhatsApp menu", () => popover(listMenu, "WhatsApp menu", [
    item("Chats", () => showWaView("chats")),
    item("Status", () => showWaView("status")),
    item("Communities", () => showWaView("communities")),
    item("Mark all as read", () => markRead(apps.whatsapp))
  ]), icon("more"));
  const waTitle = make("b", "", "WhatsApp");
  const waView = make("div", "wa-view");
  waView.hidden = true;
  list.replaceChildren(make("div", "wa-title", waTitle, newChat, listMenu), waView, make("label", "wa-search", icon("search"), search), make("div", "pills", ...pills), rows, noChats);
  // Status and Communities take the place of the chat list.
  const waRailBox = find(".wa-rail");
  const waRail = Object.fromEntries([["chats", "chat"], ["status", "status"], ["communities", "people"]].map(([name, sign]) =>
    [name, tool("", name[0].toUpperCase() + name.slice(1), () => showWaView(name), icon(sign))]));
  waRailBox.removeAttribute("aria-hidden");
  group(waRailBox, "WhatsApp").replaceChildren(...Object.values(waRail));
  const statuses = [
    { chat: chats.waSam, time: "8:15", text: "Bread is out of the oven 🥖" },
    { chat: chats.dario, time: "7:40", text: "Day off tomorrow. Finally! 🌤️" }
  ];
  function openStatus(status) {
    const { chat } = status;
    status.seen = true;
    const box = openLayer(waScene, "status-view", `${chat.name}’s status`, [
      make("div", "card-head", avatar(chat.name), make("b", "", chat.name), make("time", "", status.time), closeButton()),
      make("div", "status-text", status.text),
      button("wide", () => {
        closeLayer(false);
        openChat(chat, true);
        send(chat, "❤️");
      }, "Send ❤️")
    ]);
    box.querySelector(".close").focus({ preventScroll: true });
  }
  function showWaView(name) {
    const chatsShown = name === "chats";
    waTitle.textContent = chatsShown ? "WhatsApp" : name === "status" ? "Status" : "Communities";
    for (const [key, element] of Object.entries(waRail)) {
      element.classList.toggle("on", key === name);
      element.setAttribute("aria-pressed", String(key === name));
    }
    [...list.children].slice(2).forEach((element) => { element.hidden = !chatsShown; });
    waView.hidden = chatsShown;
    if (chatsShown) {
      waView.replaceChildren();
      filterRows();
    } else if (name === "status") {
      waView.replaceChildren(...statuses.map((status) => {
        const row = result(status.chat.name, status.time, () => {
          openStatus(status);
          row.classList.add("seen");
        }, avatar(status.chat.name));
        row.classList.toggle("seen", !!status.seen);
        return row;
      }));
    } else {
      const news = make("p", "hint", "Dario: The street market is on Sunday this week.");
      news.hidden = true;
      const more = result("Announcements", "Juniper Street bakers", () => {
        news.hidden = !news.hidden;
        more.setAttribute("aria-expanded", String(!news.hidden));
      }, chatAvatar({ group: true }));
      more.setAttribute("aria-expanded", "false");
      waView.replaceChildren(more, news, result("Bakery team", "Juniper Street bakers", () => openChat(chats.bakery, true), chatAvatar(chats.bakery)));
    }
  }

  // WhatsApp calls, chat details and search in a chat
  function startCall(chat, video) {
    let muted = false;
    let seconds = 0;
    let timer;
    const state = make("span", "", "Ringing…");
    const words = make("p", "call-words");
    words.setAttribute("aria-live", "polite");
    const self = make("div", "call-self", avatar("You"));
    self.hidden = !video;
    const mute = tool("", "Mute", () => {
      muted = !muted;
      mute.setAttribute("aria-pressed", String(muted));
      mute.replaceChildren(icon(muted ? "micoff" : "mic"));
    }, icon("mic"));
    mute.setAttribute("aria-pressed", "false");
    const camera = tool("", "Camera", () => {
      self.hidden = !self.hidden;
      camera.setAttribute("aria-pressed", String(!self.hidden));
    }, icon("cam"));
    camera.setAttribute("aria-pressed", String(video));
    const end = tool("hang", "End call", () => {
      const length = `0:${String(seconds).padStart(2, "0")}`;
      closeLayer();
      chat.log.append(make("div", "wa-day", `${video ? "Video" : "Voice"} call, ${seconds ? length : "no answer"}`));
      toEnd(chat);
    }, icon("hangup"));
    openLayer(waScene, "call-view", `Call with ${chat.name}`, [chatAvatar(chat), make("b", "", chat.name), state, words, self,
      make("div", "call-buttons", mute, camera, end), note("Simulated call. Your camera and microphone are off.")], () => clearTimeout(timer));
    end.focus({ preventScroll: true });
    const tick = () => {
      if (!seconds) words.textContent = chat.group ? "Elon: Hi! We’re all here." : "Hi! What’s up?";
      seconds = Math.min(seconds + 1, 59);
      state.textContent = `0:${String(seconds).padStart(2, "0")}`;
      timer = setTimeout(tick, 1000);
    };
    timer = setTimeout(tick, 1800);
  }
  function chatInfo(chat) {
    const shared = filesOf([chat]);
    card(chat.app, chat.group ? "Group info" : "Contact info", make("div", "about", chatAvatar(chat), make("b", "", chat.name), make("span", "", chat.info)),
      ...(shared.length ? shared.map(({ file }) => chip(chat, file)) : [note("No shared files yet.")]));
  }
  function searchChat(chat) {
    const input = make("input");
    const found = make("div", "found-list");
    input.type = "search";
    input.placeholder = "Search messages";
    input.setAttribute("aria-label", `Search messages in ${chat.name}`);
    input.oninput = () => {
      const words = input.value.trim().toLowerCase();
      const hits = words ? messages(chat).filter(({ text }) => text.toLowerCase().includes(words)) : [];
      found.replaceChildren(...hits.map((message) => result(message.person, message.text, () => showMessage(message))), ...(words && !hits.length ? [note("No messages found.")] : []));
    };
    card(chat.app, `Search ${chat.name}`, input, found);
    input.focus({ preventScroll: true });
  }
  const waActive = () => apps.whatsapp.active;
  const chatMenu = tool("tool", "Chat menu", () => popover(chatMenu, "Chat menu", [
    item(waActive().group ? "Group info" : "Contact info", () => chatInfo(waActive())),
    item("Search messages", () => searchChat(waActive())),
    item("Mute notifications", () => {
      waActive().muted = !waActive().muted;
      renderRows(apps.whatsapp);
      say(apps.whatsapp.scene, waActive().muted ? "Notifications muted." : "Notifications on.");
    }, !!waActive().muted)
  ]), icon("more"));
  [...find(".wa-head").querySelectorAll(":scope > svg")].forEach((drawn, i) => drawn.replaceWith([
    tool("tool", "Video call", () => startCall(waActive(), true), icon("cam")),
    tool("tool", "Voice call", () => startCall(waActive(), false), icon("phone")), chatMenu][i]));

  // Small screens show either the list or a chat.
  const backCount = make("span");
  const back = button("wa-back", () => {
    showList(true);
    apps.whatsapp.active.row.hidden ? search.focus({ preventScroll: true }) : apps.whatsapp.active.row.focus({ preventScroll: true });
  }, hide(make("i", "", "←")), backCount);
  find(".wa-head").prepend(back);
  function showList(open) { waScene.dataset.view = open ? "list" : "chat"; }

  // Meet captions and microphone
  const meet = find(".meet");
  const captions = find(".captions");
  const lines = find(".lines");
  const sample = find(".sample");
  const mic = find(".mic");
  const cc = find(".cc");
  const micAsk = find(".mic-ask");
  let speech;
  let micWanted = false;
  let liveLine;
  let heardName = false;
  let sampleTimer;
  const samples = [sample.dataset.caption, "Aslan, can Sam take the quote?", "Aslan, summarize this call."];

  // Anything still on its way in the call. Leaving the call, or taking back a request, cancels it.
  const pending = new Map();
  function inCall(run, delay, undo) {
    const id = setTimeout(() => {
      pending.delete(id);
      run();
    }, delay);
    pending.set(id, undo);
    return id;
  }
  function cancel(id) {
    const undo = pending.get(id);
    clearTimeout(id);
    pending.delete(id);
    undo?.();
  }

  function addCaption(person, text) {
    const words = make("span", "", text);
    lines.append(make("div", "", avatar(person), make("p", "", make("b", "", person), words)));
    while (lines.children.length > 8) lines.firstElementChild.remove();
    lines.scrollTop = lines.scrollHeight;
    return words;
  }
  function hear(text, final) {
    text = text.trim();
    if (!text) return;
    if (!liveLine?.isConnected) liveLine = addCaption("You", "");
    liveLine.textContent = text;
    lines.scrollTop = lines.scrollHeight;
    if (final) finishCaption();
  }
  function finishCaption() {
    const text = liveLine?.textContent;
    liveLine = null;
    if (!text) return;
    // Speech services often spell the name differently.
    const name = /\b(?:aslan|azlan|aslam|as lan)\b[,.!?\s]*/i;
    const named = name.test(text);
    const request = text.replace(name, "").trim();
    if (!named && !heardName) return;
    // People pause after a name, so the next sentence can hold the request.
    heardName = named && !/\w{3}/.test(request);
    if (heardName) say(meet, "Aslan heard its name. Now ask a question.");
    else reply(chats.call, request, true);
  }
  function showMic(state) {
    meet.dataset.mic = state;
    mic.setAttribute("aria-label", state === "off" ? "Turn on microphone" : "Turn off microphone");
    sample.disabled = state !== "off";
  }
  function showCaptions(on) {
    captions.hidden = !on;
    cc.setAttribute("aria-pressed", String(on));
    lines.scrollTop = lines.scrollHeight;
  }
  function stopMic() {
    micAsk.hidden = true;
    if (!micWanted) return;
    micWanted = false;
    showMic("off");
    say(meet, "Microphone off.");
    speech?.stop();
  }
  function micFailed(message) {
    micWanted = false;
    liveLine = null;
    heardName = false;
    showMic("off");
    say(meet, message || "The microphone didn’t start. Try typing instead.", true);
  }
  function onState(state, message) {
    if (state === "error") {
      if (micWanted) micFailed(message);
    } else if (state === "off") {
      if (!micWanted) return;
      finishCaption();
      micWanted = false;
      showMic("off");
      say(meet, message || "Microphone off.");
    } else if (!micWanted) speech?.stop();
    else {
      showMic(state);
      say(meet, state === "listening" ? "Listening. Say “Aslan, what are the next steps?”" : "Starting the microphone…");
    }
  }
  mic.onclick = () => {
    if (micWanted) {
      finishCaption();
      heardName = false;
      stopMic();
    } else {
      micAsk.hidden = !micAsk.hidden;
      if (!micAsk.hidden) find(".mic-start").focus({ preventScroll: true });
    }
  };
  function closeMicAsk() {
    micAsk.hidden = true;
    mic.focus({ preventScroll: true });
  }
  find(".mic-cancel").onclick = closeMicAsk;
  micAsk.onkeydown = (event) => { if (event.key === "Escape") closeMicAsk(); };
  find(".mic-start").onclick = () => {
    closeMicAsk();
    clearTimeout(sampleTimer);
    liveLine = null;
    heardName = false;
    showCaptions(true);
    micWanted = true;
    onState("starting");
    try {
      speech ||= window.createDemoSpeech({
        onCaption: (text, final) => { if (micWanted) hear(text, final); },
        onState
      });
      speech.start();
    } catch {
      micFailed("Voice input isn’t available here. Try typing instead.");
    }
  };
  cc.onclick = () => showCaptions(captions.hidden);
  sample.onclick = () => {
    const words = sample.dataset.caption.split(" ");
    sample.disabled = true;
    liveLine = null;
    heardName = false;
    say(meet, "Playing a sample caption. The microphone is off.");
    const speak = (count) => {
      const final = count >= words.length;
      hear(words.slice(0, count).join(" "), final);
      if (final) {
        sample.disabled = false;
        samples.push(samples.shift());
        sample.dataset.caption = samples[0];
        sample.replaceChildren(hide(make("span", "", "▶")), ` Try “${samples[0]}”`);
      } else sampleTimer = setTimeout(() => speak(count + 1), 180);
    };
    speak(reducedMotion.matches ? words.length : 1);
  };
  showMic("off");

  // Meet participants, panel and call controls
  const grid = find(".grid");
  const tiles = {};
  for (const tile of grid.children) {
    const name = tile.querySelector(":scope > span").textContent;
    const label = make("span");
    const pin = button("pin", () => pinTile(tile.classList.contains("big") ? "" : name), label);
    const show = (pinned) => {
      tile.classList.toggle("big", pinned);
      label.textContent = pinned ? "Unpin" : "Pin";
      pin.setAttribute("aria-label", `${label.textContent} ${name}`);
    };
    // People other than you show sound bars while they talk and a muted icon while they don't.
    if (name !== "You") tile.querySelector("em").replaceChildren(make("i"), make("i"), make("i"), icon("micoff"));
    tile.append(pin);
    tiles[name] = { tile, show };
    show(false);
  }
  function pinTile(name) {
    for (const [other, { show }] of Object.entries(tiles)) show(other === name);
    grid.classList.toggle("pinned", !!name);
  }
  function speakUp(person, text) {
    return inCall(() => {
      for (const { tile } of Object.values(tiles)) tile.classList.toggle("talking", tile === tiles[person].tile);
      // A live caption stays last, so your own words keep growing in place.
      addCaption(person, text);
      if (liveLine?.isConnected) lines.append(liveLine.closest(".lines > div"));
      say(meet, `${person}: ${text}`);
    }, 1200);
  }

  const chatPanel = find(".call-chat");
  const people = make("div", "people");
  people.setAttribute("role", "group");
  people.setAttribute("aria-label", "People in the call");
  function renderPeople() {
    const doing = { Dario: "Calling the supplier", Demis: "No task yet", Sam: facts.quote === "Sam" ? "Sending the quote" : "No task yet", You: facts.quote === "You" ? "Sending the quote" : "No task" };
    people.replaceChildren(...Object.entries(doing).map(([name, task]) => {
      const row = button("", () => {
        showPanel("chat");
        chats.call.log.focus({ preventScroll: true });
        submit(chats.call, name === "You" ? "@aslan What’s my task?" : `@aslan What is ${name} doing?`);
      }, avatar(name), make("span", "", make("b", "", name), make("small", "", task)));
      row.setAttribute("aria-label", `${name}: ${task}. Ask Aslan about ${name === "You" ? "your part" : name}`);
      return row;
    }), make("div", "", avatar("Aslan"), make("span", "", make("b", "", "Aslan"), make("small", "", "Taking notes"))));
  }
  const panelTabs = ["chat", "people"].map((name) => {
    const element = button("", () => showPanel(name), name === "chat" ? "Chat" : "People");
    return element;
  });
  const toggle = (name) => showPanel(chatPanel.dataset.panel === name ? "" : name);
  const sideIcons = [tool("", "People", () => toggle("people"), icon("people")), tool("", "Chat", () => toggle("chat"), icon("chat"))];
  const sideBox = find(".controls .side");
  sideBox.removeAttribute("aria-hidden");
  sideBox.replaceChildren(...sideIcons);
  function showPanel(name) {
    chatPanel.dataset.panel = name;
    chatPanel.hidden = !name;
    if (!name) sideIcons[1].focus({ preventScroll: true });
    panelTabs.forEach((tab, i) => tab.setAttribute("aria-pressed", String((i ? "people" : "chat") === name)));
    sideIcons.forEach((element, i) => {
      const on = (i ? "chat" : "people") === name;
      element.classList.toggle("on", on);
      element.setAttribute("aria-pressed", String(on));
    });
    chats.call.log.hidden = people.hidden = true;
    (name === "people" ? people : chats.call.log).hidden = false;
    toEnd(chats.call);
  }
  const panelHead = make("div", "panel-tabs", ...panelTabs, tool("close", "Close panel", () => showPanel(""), draw("M6 6l12 12M18 6L6 18")));
  panelHead.setAttribute("role", "group");
  panelHead.setAttribute("aria-label", "Call panel");
  chatPanel.querySelector("h4").replaceWith(panelHead);
  chats.call.log.after(people);
  renderPeople();
  showPanel("chat");

  // Turns a drawn call control into a working button.
  function control(name, label, onclick) {
    const drawn = find(`.controls use[href="#i-${name}"]`).closest("span");
    const element = button(drawn.className, onclick, ...drawn.childNodes);
    element.setAttribute("aria-label", label);
    element.title = label;
    drawn.replaceWith(element);
    return element;
  }
  function react(person, emoji) {
    const burst = hide(make("span", "burst", emoji));
    tiles[person].tile.append(burst);
    setTimeout(() => burst.remove(), 2600);
  }
  const reactMenu = (anchor) => popover(anchor, "Send a reaction", ["👍", "❤️", "👏", "🎉", "😂"].map((emoji) => tool("", `Send ${emoji}`, () => {
    closePop(true);
    react("You", emoji);
    setTimeout(() => react("Sam", emoji), 700);
    say(meet, `You sent ${emoji}. Sam sent one back.`);
  }, emoji)), "emoji");
  const smile = control("smile", "Send a reaction", () => reactMenu(smile));

  // Your camera is always the cat. Effects and devices are part of the simulation.
  const you = tiles.You.tile;
  let camera = true;
  let effect = "None";
  let device = "Default microphone";
  let quiet = true;
  const cameraOff = hide(make("span", "cam-off", "You"));
  cameraOff.hidden = true;
  you.prepend(cameraOff);
  function toggleCamera() {
    camera = !camera;
    find(".cam.you").hidden = !camera;
    cameraOff.hidden = camera;
    cameraButton.setAttribute("aria-label", camera ? "Turn off camera" : "Turn on camera");
    cameraButton.title = cameraButton.getAttribute("aria-label");
    cameraButton.classList.toggle("off", !camera);
    say(meet, camera ? "Demo camera on." : "Demo camera off.");
  }
  const cameraButton = tool("cam-button", "Turn off camera", toggleCamera, icon("cam"));
  const cameraEffects = (anchor = moreButton) => popover(anchor, "Camera effects", [
    ...["None", "Sunset", "Garden"].map((name) => item(name === "None" ? "No effect" : name, () => {
      effect = name;
      you.dataset.effect = name.toLowerCase();
      if (!camera) toggleCamera();
    }, effect === name)),
    note("Your real camera isn’t used.")
  ]);
  const cameraMenu = tool("chevron", "Camera effects", () => cameraEffects(cameraMenu), "⌃");
  const micMenu = tool("chevron", "Microphone options", () => {
    micAsk.hidden = true;
    popover(micMenu, "Microphone options", [
      ...["Default microphone", "Sample headset"].map((name) => item(name, () => { device = name; say(meet, `${name} selected in the demo.`); }, device === name)),
      item("Noise cancellation", () => { quiet = !quiet; }, quiet),
      note("These choices only change the demo.")
    ]);
  }, "⌃");
  const [micPair, cameraPair] = find(".controls").querySelectorAll(".pair");
  micPair.querySelector("small").replaceWith(micMenu);
  cameraPair.removeAttribute("aria-hidden");
  cameraPair.replaceChildren(cameraMenu, cameraButton);

  // Sharing shows a sample document, never the real screen.
  let shareTile;
  let seen;
  const callAsks = [...chats.call.asks];
  function stopShare() {
    if (!shared) return;
    const focused = shareTile.contains(document.activeElement);
    shared = null;
    cancel(seen);
    shareTile.remove();
    grid.classList.remove("sharing");
    shareButton.setAttribute("aria-pressed", "false");
    setAsks(chats.call, [...callAsks]);
    say(meet, "You stopped sharing.");
    if (focused) (shareButton.offsetWidth ? shareButton : moreButton).focus({ preventScroll: true });
  }
  function startShare(file) {
    stopShare();
    pinTile("");
    shared = file;
    shareTile = group(make("div", "share", page(file), button("stop-share", stopShare, "Stop sharing")), `You’re sharing ${file.name}`);
    shareTile.firstElementChild.tabIndex = 0; // It scrolls when the call is small.
    grid.prepend(shareTile);
    grid.classList.add("sharing");
    shareButton.setAttribute("aria-pressed", "true");
    setAsks(chats.call, ["@aslan What’s on the screen?", ...callAsks]);
    say(meet, `You’re sharing ${file.name}.`);
    seen = speakUp("Dario", "Thanks, I can see it.");
  }
  const shareMenu = (anchor) => popover(anchor, "Share a screen", [
    ...[files.quote, files.kiln].map((file) => item(file.name, () => startShare(file), undefined, glyph(file))),
    ...(shared ? [item("Stop sharing", stopShare)] : []),
    note("Samples only. Your real screen isn’t shared.")
  ]);
  const shareButton = control("share", "Share a screen", () => shareMenu(shareButton));
  shareButton.setAttribute("aria-pressed", "false");
  const moreButton = control("more", "More options", () => popover(moreButton, "More options", [
    item(camera ? "Turn off camera" : "Turn on camera", toggleCamera),
    item("Camera effects", () => cameraEffects()),
    item("Send a reaction", () => reactMenu(moreButton)),
    item("Share a screen", () => shareMenu(moreButton)),
    item(grid.classList.contains("pinned") ? "Show everyone equally" : "Focus on Dario", () => {
      if (shared) stopShare();
      pinTile(grid.classList.contains("pinned") ? "" : "Dario");
    })
  ]));

  let goAhead;
  const raised = hide(make("span", "raised", "✋"));
  const hand = control("hand", "Raise hand", () => {
    const up = hand.getAttribute("aria-pressed") !== "true";
    hand.setAttribute("aria-pressed", String(up));
    raised.hidden = !up;
    cancel(goAhead);
    if (up) goAhead = speakUp("Dario", "Yes, go ahead!");
    else say(meet, "You lowered your hand.");
  });
  hand.setAttribute("aria-pressed", "false");
  raised.hidden = true;
  tiles.You.tile.append(raised);

  const callScene = meet.querySelector(".scene");
  const leave = control("hangup", "Leave call", () => {
    clearTimeout(sampleTimer);
    liveLine?.closest(".lines > div")?.remove();
    liveLine = null;
    heardName = false;
    stopMic();
    closeLayers();
    stopShare();
    [...pending.keys()].forEach(cancel);
    sample.disabled = false;
    if (hand.getAttribute("aria-pressed") === "true") hand.click();
    const rejoin = button("rejoin", () => {
      left.remove();
      [...callScene.children].forEach((child) => { child.inert = false; });
      leave.focus({ preventScroll: true });
    }, "Rejoin");
    const steps = facts.quote === "You" ? "You: send the quote tomorrow" : "Sam: send the quote tomorrow";
    const left = make("div", "left-call", make("b", "", "You left the call"),
      make("div", "recap", avatar("Aslan"), make("div", "", make("b", "", "Aslan’s notes"), make("div", "", "Dario: call the supplier today"), make("div", "", steps))), rejoin);
    left.setAttribute("role", "group");
    left.setAttribute("aria-label", "Call ended");
    [...callScene.children].forEach((child) => { child.inert = true; });
    callScene.append(left);
    rejoin.focus({ preventScroll: true });
  });

  // Carousel
  let active = 0;
  let playing = false;
  let timer;
  function showExample(index) {
    if (index === active) return;
    closeLayers();
    stopMic();
    active = index;
    showUrl();
    tabs.forEach((tab, i) => {
      tab.setAttribute("aria-pressed", String(i === index));
      scenes[i].hidden = i !== index;
    });
  }
  function play(enabled) {
    playing = enabled;
    clearInterval(timer);
    rotate.textContent = playing ? "Ⅱ" : "▶";
    rotate.setAttribute("aria-label", playing ? "Pause examples" : "Play examples");
    if (playing && !document.hidden && !examples.hidden) {
      timer = setInterval(() => {
        // Hold still while someone is reading or using an example.
        if (!find(".conversations:is(:hover, :focus-within)")) showExample((active + 1) % tabs.length);
      }, 7000);
    }
  }
  tabs.forEach((tab, i) => tab.onclick = () => {
    play(false);
    showExample(i);
  });
  for (const type of ["pointerdown", "focusin", "input"]) {
    find(".conversations").addEventListener(type, () => { if (playing) play(false); });
  }
  rotate.onclick = () => play(!playing);
  reducedMotion.onchange = () => { if (reducedMotion.matches) play(false); };
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopMic();
    play(playing);
  });
  window.addEventListener("pagehide", stopMic);
  window.addEventListener("hashchange", () => {
    if (examples.hidden) stopMic();
    play(playing);
  });
  // Never keep listening once the call has scrolled out of sight.
  new IntersectionObserver(([entry]) => { if (!entry.isIntersecting) stopMic(); }).observe(examples);
  for (const app of Object.values(apps)) renderRows(app);
  showView();
  showWaView("chats");
  play(false);
})();
