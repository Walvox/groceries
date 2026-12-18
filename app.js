// Groceries – a tiny shared shopping list.
// Data lives in Firebase (Firestore). Two collections:
//   items/{id}   one per grocery item ever added (the "Saved" list).
//                onList=true means it is on the current shopping list.
//   recipes/{id} name, ingredients [{name, note}], steps

import { initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import {
  getAuth, GoogleAuthProvider, signInWithPopup, onAuthStateChanged, signOut,
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import {
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
  collection, doc, onSnapshot, addDoc, updateDoc, deleteDoc, setDoc, serverTimestamp, increment,
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";
import { firebaseConfig, recaptchaSiteKey } from "./config.js";
const SDK = "https://www.gstatic.com/firebasejs/13.4.0/";

const fb = initializeApp(firebaseConfig);
const auth = getAuth(fb);
// Keeps a copy on the phone so the app works with bad signal in the store.
const db = initializeFirestore(fb, {
  localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
});

const $ = (id) => document.getElementById(id);
let items = [];   // all saved items
let recipes = [];
let plan = [];   // planned meals: { date: "YYYY-MM-DD", recipeId?, title }
let unsubs = [];

// ---------- Sign in ----------
$("signin-btn").onclick = async () => {
  $("signin-msg").textContent = "";
  try {
    await signInWithPopup(auth, new GoogleAuthProvider());
  } catch (e) {
    $("signin-msg").textContent = "Sign-in didn't work: " + (e.code || e.message);
  }
};

onAuthStateChanged(auth, (user) => {
  unsubs.forEach((u) => u()); unsubs = [];
  if (!user) { show("signin"); return; }
  show("app");
  listen();
});

function show(which) {
  $("signin").hidden = which !== "signin";
  $("app").hidden = which !== "app";
}

function listen() {
  const onErr = (e) => {
    if (e.code === "permission-denied") {
      signOut(auth);
      $("signin-msg").textContent = "That Google account isn't allowed to use this list.";
    } else toast("Sync problem: " + e.code);
  };
  unsubs.push(onSnapshot(collection(db, "items"), (snap) => {
    // "estimate" fills in just-saved times right away (instead of blank until
    // the server confirms), so a tap like "Have it?" shows up at once.
    items = snap.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: "estimate" }) }));
    renderList(); renderSaved(); renderSuggest(); renderRecipes(); renderPlan();
  }, onErr));
  unsubs.push(onSnapshot(collection(db, "recipes"), (snap) => {
    recipes = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    renderRecipes(); renderPlan();
  }, onErr));
  unsubs.push(onSnapshot(collection(db, "meta"), (snap) => {
    const d = snap.docs.find((x) => x.id === "sections");
    setSections(d?.data()?.list);
    places = snap.docs.find((x) => x.id === "places")?.data()?.list || [];
    renderRecipes();
    renderList(); renderSaved();
  }, onErr));
  unsubs.push(onSnapshot(collection(db, "plan"), (snap) => {
    plan = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    renderPlan(); renderRecipes();
  }, onErr));
}

// ---------- Tabs ----------
const titles = { list: "Shopping list", saved: "Saved items", recipes: "Meals", plan: "Meal plan" };
let currentTab = "list";
function showTab(tab) {
  currentTab = tab;
  document.querySelectorAll("nav button").forEach((x) => x.classList.toggle("active", x.dataset.tab === tab));
  for (const t of ["list", "saved", "recipes", "plan"]) $("tab-" + t).hidden = t !== tab;
  $("title").textContent = titles[tab];
}
document.querySelectorAll("nav button").forEach((b) => {
  b.onclick = () => {
    if (b.dataset.tab === currentTab) return;
    // Leaving the List adds one "back" step, so the phone's back gesture
    // returns to the List instead of leaving the app.
    if (currentTab === "list") history.pushState({ tab: b.dataset.tab }, "");
    else history.replaceState({ tab: b.dataset.tab }, "");
    showTab(b.dataset.tab);
  };
});

// ---------- Back gesture ----------
// Back closes an open pop-up first, then returns to the List, then stays on the List.
// A hidden "floor" entry sits under the List. Backing onto it puts the List
// back on top, so the gesture never leaves the page (which can show a black
// screen on Android). Leave the app with the Home gesture instead.
history.replaceState({ tab: "list", floor: true }, "");
history.pushState({ tab: "list" }, "");
let ignoreNextPop = false;
window.addEventListener("popstate", (e) => {
  if (ignoreNextPop) { ignoreNextPop = false; return; }
  if (e.state?.floor) {
    history.pushState({ tab: "list" }, "");
    if (!$("sheet").hidden) hideSheet();
    if (currentTab !== "list") showTab("list");
    return;
  }
  if (!$("sheet").hidden) { hideSheet(); return; }
  if (currentTab !== "list") showTab("list");
});
// If the phone restores a frozen copy of the page, reload it so it's never blank.
window.addEventListener("pageshow", (e) => { if (e.persisted) location.reload(); });

// ---------- Item helpers ----------
const clean = (s) => s.trim().replace(/\s+/g, " ");
// Every word starts with a capital: "ground beef" shows as "Ground Beef".
const cap = (s) => (s ? s.replace(/(^|[\s\-\/(])(\p{Ll})/gu, (m, sep, ch) => sep + ch.toLocaleUpperCase()) : s);
const key = (s) => clean(s).toLowerCase();
// Same item even if typed differently: case and simple plurals are ignored ("egg" = "Eggs").
const findItem = (name) => matchItem(name);

// Put an item on the list (creating it in Saved if it's new).
async function addToList(name, qty = 1) {
  name = cap(clean(name));
  if (!name) return;
  const existing = findItem(name);
  if (!existing) {
    await addDoc(collection(db, "items"), {
      name, key: key(name), qty, onList: true, addedAt: serverTimestamp(), category: guessCategory(name),
      lastBought: null, timesBought: 0, timesAdded: 1,
    });
  } else if (existing.onList) {
    await updateDoc(doc(db, "items", existing.id), { qty: increment(qty) });
  } else {
    await updateDoc(doc(db, "items", existing.id), {
      onList: true, qty, addedAt: serverTimestamp(), timesAdded: increment(1),
    });
  }
}

// Add straight to Saved: not on the list, not bought, no counts.
$("save-form").onsubmit = async (e) => {
  e.preventDefault();
  const names = $("save-input").value.split(/[,\n]/).map((x) => cap(clean(parseQty(x).name || ""))).filter(Boolean);
  $("save-input").value = "";
  const added = [], had = [];
  for (const name of names) {
    if (findItem(name)) { had.push(findItem(name).name); continue; }
    await addDoc(collection(db, "items"), {
      name, key: key(name), qty: 1, onList: false, addedAt: null, category: guessCategory(name),
      lastBought: null, timesBought: 0, timesAdded: 0,
    });
    added.push(name);
  }
  if (added.length) toast(`Saved ${added.join(", ")}`);
  else if (had.length) toast(`Already saved: ${had.join(", ")}`);
};

$("add-form").onsubmit = (e) => {
  e.preventDefault();
  const v = $("add-input").value;
  $("add-input").value = "";
  renderSuggest();
  addMany(v);
};

// Several items at once: "milk, eggs, bread" or one per line. Quantities: "2 milk" or "milk x2".
function addMany(text) {
  let n = 0;
  for (const part of text.split(/[,\n]/)) {
    const { name, qty } = parseQty(part);
    if (name) { addToList(name, qty); n++; }
  }
  return n;
}

// Writing pad, made for the S Pen: separate lines, one item per line, so
// each thing she writes lands in its own box. The lines are all created up
// front and nothing on the page changes while she writes (changing the page
// mid-stroke was interrupting the pen). Nothing is focused on open, so the
// keyboard stays away unless a line is tapped with a finger.
$("write-btn").onclick = () => {
  const lines = el("div", "writelines");
  const addLines = (n) => {
    for (let i = 0; i < n; i++) {
      const line = input("");
      line.className = "writeline";
      line.autocapitalize = "words";
      line.setAttribute("aria-label", "Item");
      lines.append(line);
    }
  };
  addLines(10);
  const more = el("button", "wide", "+ More lines");
  more.onclick = () => addLines(5);
  const add = el("button", "primary wide", "Add to list");
  add.onclick = () => {
    const text = [...lines.children].map((l) => l.value).join("\n");
    const n = addMany(text);
    closeSheet();
    if (n) toast(`Added ${n} item${n === 1 ? "" : "s"}`);
  };
  openSheet([
    el("h2", "", "Write a list"),
    el("p", "muted small", "One item per line. Write \"2 eggs\" for more than one."),
    add, lines, more,
  ]);
};

function parseQty(text) {
  let t = clean(text), qty = 1, m;
  if ((m = t.match(/^(\d{1,2})\s+(.+)$/))) { qty = +m[1]; t = m[2]; }
  else if ((m = t.match(/^(.+?)\s*[x×]\s*(\d{1,2})$/i))) { t = m[1]; qty = +m[2]; }
  return { name: t, qty: Math.max(1, qty) };
}

// ---------- Suggestions while typing ----------
// Your saved items come first (most often bought first), then common groceries.
const COMMON = ("Apples,Avocados,Bacon,Bagels,Baking powder,Baking soda,Bananas,Basil,Beans,Beef broth,Bell peppers," +
  "Berries,Black beans,Blueberries,Bread,Broccoli,Brown sugar,Butter,Buns,Cabbage,Canned tomatoes,Carrots,Cauliflower," +
  "Celery,Cereal,Cheddar cheese,Cheese,Chicken breast,Chicken broth,Chicken thighs,Chips,Chocolate,Cilantro,Cinnamon," +
  "Coffee,Coffee creamer,Cookies,Corn,Cottage cheese,Crackers,Cream cheese,Cucumbers,Deli meat,Dish soap,Eggs,Flour," +
  "Frozen pizza,Frozen vegetables,Garlic,Ginger,Grapes,Greek yogurt,Green beans,Ground beef,Ground turkey,Ham,Heavy cream," +
  "Honey,Hot dogs,Hot sauce,Hummus,Ice cream,Jam,Jelly,Juice,Ketchup,Laundry detergent,Lemons,Lettuce,Limes,Maple syrup," +
  "Mayonnaise,Milk,Mozzarella,Mushrooms,Mustard,Oatmeal,Oats,Olive oil,Olives,Onions,Orange juice,Oranges,Paper towels," +
  "Parmesan,Pasta,Pasta sauce,Peanut butter,Pears,Peas,Pepper,Pickles,Pineapple,Pork chops,Potatoes,Pretzels,Rice," +
  "Romaine,Salad dressing,Salmon,Salsa,Salt,Sandwich bags,Sausage,Shampoo,Shrimp,Sour cream,Soy sauce,Spaghetti,Spinach," +
  "Sparkling water,Steak,Strawberries,Sugar,Sweet potatoes,Tea,Tissues,Toilet paper,Tomatoes,Toothpaste,Tortilla chips," +
  "Tortillas,Trash bags,Tuna,Turkey,Vanilla,Vegetable oil,Vinegar,Water,Watermelon,Whipped cream,Yogurt,Zucchini").split(",");

$("add-input").oninput = () => renderSuggest();

function renderSuggest() {
  const q = key($("add-input").value);
  const box = $("suggest");
  if (!q) { box.hidden = true; box.replaceChildren(); return; }
  const score = (name) => {
    const k = key(name);
    if (k.startsWith(q)) return 0;
    if (k.split(" ").some((w) => w.startsWith(q))) return 1;
    if (k.includes(q)) return 2;
    return -1;
  };
  const seen = new Set(items.map((i) => i.key));
  const saved = items.filter((i) => !i.onList && score(i.name) >= 0)
    .sort((a, b) => score(a.name) - score(b.name) || (b.timesBought || 0) - (a.timesBought || 0))
    .map((i) => i.name);
  const common = COMMON.filter((n) => !seen.has(key(n)) && score(n) >= 0)
    .sort((a, b) => score(a) - score(b));
  const picks = [...saved, ...common].slice(0, 6);
  box.replaceChildren(...picks.map((name) => {
    const b = el("button", "chip", cap(name));
    b.type = "button";
    // Keep the keyboard open when tapping a suggestion.
    b.onpointerdown = (e) => e.preventDefault();
    b.onclick = () => {
      $("add-input").value = "";
      renderSuggest();
      addToList(name);
      toast(`Added ${name}`);
    };
    return b;
  }));
  box.hidden = picks.length === 0;
}

function setQty(item, qty) {
  if (qty < 1) qty = 1;
  updateDoc(doc(db, "items", item.id), { qty });
}

function boughtIt(item) {
  updateDoc(doc(db, "items", item.id), {
    onList: false, lastBought: serverTimestamp(), timesBought: increment(1),
  });
  toast(`Got ${item.name}`, "Undo", () =>
    updateDoc(doc(db, "items", item.id), {
      onList: true, lastBought: item.lastBought ?? null, timesBought: increment(-1),
    }));
}

// ---------- Categories ----------
// In rough store order. Each item gets a guess from its name; you can change it when editing.
// The list is shared between both phones (meta/sections) and editable from the menu.
const DEFAULT_SECTIONS = [
  ["Produce", "apple,avocado,banana,basil,berr,broccoli,cabbage,carrot,cauliflower,celery,cilantro,corn,cucumber,fruit,garlic,ginger,grape,green bean,herb,kale,lemon,lettuce,lime,mango,melon,mushroom,onion,orange,parsley,peach,pear,pepper,pineapple,potato,romaine,salad,spinach,squash,strawberr,tomato,vegetable,zucchini"],
  ["Bakery", "bagel,baguette,bread,bun,cake,croissant,muffin,pita,roll,tortilla"],
  ["Meat & seafood", "bacon,beef,chicken,fish,ground,hot dog,lamb,pork,salmon,sausage,shrimp,steak,tilapia,tuna,turkey"],
  ["Cooler", "butter,cheddar,cheese,cottage,cream,creamer,egg,milk,mozzarella,parmesan,sour cream,cream cheese,yogurt,deli,ham,hummus,prosciutto,salami,lunch meat,string cheese,dip,refrigerated"],
  ["Freezer", "frozen,ice cream,bag of ice,frozen pizza,pizza rolls,popsicle,waffle,hot pocket,hotpocket,burrito,nugget,fries,tater tot,pot pie,lean cuisine,frozen dinner"],
  ["Pantry", "baking,bean,broth,cereal,cinnamon,flour,honey,jam,jelly,ketchup,maple,mayo,mustard,noodle,oat,oil,olive,pasta,peanut,peanut butter,pickle,rice,salsa,salt,sauce,soup,spaghetti,spice,sugar,syrup,vanilla,vinegar,canned,pizza sauce"],
  ["Snacks", "candy,chip,chocolate,cookie,cracker,granola,nut,popcorn,pretzel,tortilla chip"],
  ["Drinks", "beer,coffee,juice,orange juice,soda,sparkling,tea,water,wine"],
  ["Household", "bag,battery,bleach,cleaner,detergent,dish,foil,napkin,paper towel,plastic wrap,sponge,toilet paper,trash"],
  ["Personal care", "conditioner,deodorant,floss,lotion,razor,shampoo,soap,tissue,toothbrush,toothpaste"],
  ["Pharmacy", "allergy,antacid,advil,bandage,band-aid,cold medicine,cough,first aid,ibuprofen,medicine,pharmacy,prescription,tylenol,vitamin,thermometer,pain relief"],
];
const OTHER = "Other";
let CATEGORIES = DEFAULT_SECTIONS;
let CAT_NAMES = [...CATEGORIES.map(([c]) => c), OTHER];
function setSections(list) {
  CATEGORIES = Array.isArray(list) && list.length ? list.map((x) => [x.name, x.words || ""]) : DEFAULT_SECTIONS;
  CAT_NAMES = [...CATEGORIES.map(([c]) => c), OTHER];
}

function guessCategory(name) {
  const k = " " + key(name) + " ";
  let best = OTHER, bestLen = 0;
  for (const [cat, words] of CATEGORIES) {
    for (const w of words.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean)) {
      // Longest matching keyword wins, so "ice cream" beats "cream".
      if (w.length > bestLen && k.includes(" " + w)) { best = cat; bestLen = w.length; }
    }
  }
  return best;
}
// Older group names, mapped to the current ones.
const RENAMED = { "Dairy & eggs": "Cooler", "Deli": "Cooler", "Frozen": "Freezer" };
const catOf = (item) => {
  const c = RENAMED[item.category] || item.category;
  return CAT_NAMES.includes(c) ? c : guessCategory(item.name);
};

// Flat or grouped view, remembered on each phone.
let groupView = localStorage.getItem("groupView") === "1";
function syncViewToggle() {
  document.querySelectorAll("#view-toggle button").forEach((b) =>
    b.classList.toggle("active", (b.dataset.view === "groups") === groupView));
}
document.querySelectorAll("#view-toggle button").forEach((b) => {
  b.onclick = () => {
    groupView = b.dataset.view === "groups";
    localStorage.setItem("groupView", groupView ? "1" : "0");
    syncViewToggle(); renderList();
  };
});
syncViewToggle();

// ---------- Render: list ----------
function listRow(item) {
  const li = el("li", "row");
  const check = el("button", "check"); check.setAttribute("aria-label", "Bought it");
  check.onclick = () => { li.classList.add("done"); setTimeout(() => boughtIt(item), 180); };
  const name = el("button", "name");
  name.append(el("span", "", cap(item.name)));
  name.append(el("small", "muted", addedText(item)));
  name.onclick = () => editItemSheet(item);
  const minus = el("button", "qtybtn", "−"); minus.onclick = () => setQty(item, item.qty - 1);
  const qty = el("span", "qty", String(item.qty ?? 1));
  const plus = el("button", "qtybtn", "+"); plus.onclick = () => setQty(item, (item.qty ?? 1) + 1);
  li.append(check, name, minus, qty, plus);
  return li;
}

function renderList() {
  const on = items.filter((i) => i.onList)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  const ul = $("list");
  if (!groupView) {
    ul.replaceChildren(...on.map(listRow));
  } else {
    const out = [];
    for (const cat of CAT_NAMES) {
      const inCat = on.filter((i) => catOf(i) === cat);
      if (!inCat.length) continue;
      out.push(el("li", "cat-head", `${cat} (${inCat.length})`));
      out.push(...inCat.map(listRow));
    }
    ul.replaceChildren(...out);
  }
  $("list-empty").hidden = on.length > 0;
  $("clear-list").hidden = on.length === 0;
}

// Clear the whole list: either everything was bought, or just start over.
$("clear-list").onclick = () => {
  const on = items.filter((i) => i.onList);
  if (!on.length) return;
  const bought = el("button", "primary wide", `Mark all ${on.length} as bought`);
  bought.onclick = async () => {
    closeSheet();
    await Promise.all(on.map((i) => updateDoc(doc(db, "items", i.id), {
      onList: false, lastBought: serverTimestamp(), timesBought: increment(1),
    })));
    toast(`Cleared ${on.length} item${on.length === 1 ? "" : "s"} as bought`, "Undo", () =>
      Promise.all(on.map((i) => updateDoc(doc(db, "items", i.id), { onList: true, lastBought: i.lastBought ?? null, timesBought: increment(-1) }))));
  };
  const remove = el("button", "wide", "Move back to Saved (not bought)");
  remove.onclick = async () => {
    closeSheet();
    await Promise.all(on.map((i) => updateDoc(doc(db, "items", i.id), { onList: false })));
    toast(`Moved ${on.length} item${on.length === 1 ? "" : "s"} back to Saved`, "Undo", () =>
      Promise.all(on.map((i) => updateDoc(doc(db, "items", i.id), { onList: true }))));
  };
  openSheet([
    el("h2", "", "Clear the list?"),
    el("p", "muted small", "Either way they stay in Saved, so you can add them again with one tap."),
    bought, remove,
  ]);
};

// ---------- Render: saved ----------
$("saved-search").oninput = () => renderSaved();

// Saved sort: A–Z (default) or most often added to the list. Remembered on each phone.
let savedSort = localStorage.getItem("savedSort2") || "most";
function syncSortToggle() {
  document.querySelectorAll("#sort-toggle button").forEach((b) => b.classList.toggle("active", b.dataset.sort === savedSort));
}
document.querySelectorAll("#sort-toggle button").forEach((b) => {
  b.onclick = () => { savedSort = b.dataset.sort; localStorage.setItem("savedSort2", savedSort); syncSortToggle(); renderSaved(); };
});
syncSortToggle();
function renderSaved() {
  const q = key($("saved-search").value);
  const added = (i) => i.timesAdded ?? i.timesBought ?? 0;
  // "Most added" shows only things you've actually bought (searching still finds everything).
  const list = items.filter((i) => (q ? i.key.includes(q) : savedSort !== "most" || (i.timesBought || 0) > 0))
    .sort((a, b) => (savedSort === "most" ? added(b) - added(a) : 0) || a.key.localeCompare(b.key));
  $("saved").replaceChildren(...list.map((item) => {
    const li = el("li", "row" + (item.onList ? " onlist" : ""));
    const main = el("button", "name");
    main.append(el("span", "", cap(item.name)));
    main.append(el("small", "muted", item.onList ? "On the list" : lastBoughtText(item)));
    main.onclick = () => {
      if (item.onList) { toast(`${item.name} is already on the list`); return; }
      addToList(item.name, 1);
      toast(`Added ${item.name}`, "Undo", () => updateDoc(doc(db, "items", item.id), { onList: false }));
    };
    const edit = el("button", "icon", "✎"); edit.setAttribute("aria-label", "Edit");
    edit.onclick = () => editItemSheet(item);
    li.append(main, edit);
    return li;
  }));
  const empty = $("saved-empty");
  empty.hidden = list.length > 0;
  empty.textContent = !items.length ? "Items you add to the list are saved here automatically."
    : q ? `No saved items match "${$("saved-search").value}".`
    : "Nothing bought yet. Items show up here once you check them off the list. Tap A–Z to see everything saved.";
}

function addedText(item) {
  const secs = item.addedAt?.seconds;
  if (!secs) return "Added just now";
  const d = new Date(secs * 1000), today = new Date();
  const dayStart = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((dayStart(today) - dayStart(d)) / 86400000);
  if (days <= 0) return "Added today";
  if (days === 1) return "Added yesterday";
  return "Added " + d.toLocaleDateString(undefined, { weekday: days < 7 ? "short" : undefined, month: "short", day: "numeric" });
}

function lastBoughtText(item) {
  if (!item.lastBought?.seconds) return "Never bought";
  const days = Math.floor((Date.now() / 1000 - item.lastBought.seconds) / 86400);
  if (days <= 0) return "Bought today";
  if (days === 1) return "Bought yesterday";
  return `Bought ${days} days ago`;
}


// ---------- Edit item sheet ----------
function editItemSheet(item) {
  const name = input(item.name);
  const qty = input(String(item.qty ?? 1), "number"); qty.min = 1; qty.inputMode = "numeric";
  const save = el("button", "primary wide", "Save");
  save.onclick = async () => {
    const n = cap(clean(name.value));
    if (!n) return;
    const other = findItem(n);
    if (other && other.id !== item.id) { toast(`You already have "${other.name}"`); return; }
    await updateDoc(doc(db, "items", item.id), {
      name: n, key: key(n), qty: Math.max(1, parseInt(qty.value) || 1), category: cat.value,
    });
    closeSheet();
  };
  const cat = el("select");
  for (const c of CAT_NAMES) { const o = el("option", "", c); o.value = c; cat.append(o); }
  cat.value = catOf(item);
  const parts = [el("h2", "", "Edit item"), label("Name", name), label("How many", qty), label("Aisle / category", cat), save];
  if (item.onList) {
    const rm = el("button", "wide", "Take off the list");
    rm.onclick = () => { updateDoc(doc(db, "items", item.id), { onList: false }); closeSheet(); };
    parts.push(rm);
  }
  const del = el("button", "danger wide", "Delete from saved items");
  del.onclick = () => {
    if (del.dataset.armed) { deleteDoc(doc(db, "items", item.id)); closeSheet(); }
    else { del.dataset.armed = 1; del.textContent = "Tap again to delete for good"; }
  };
  parts.push(del);
  openSheet(parts);
}

// ---------- Recipes ----------
// ---------- Meals tab ----------
// Every meal you have a recipe for or have planned, most picked first.
// Recipes show what you're missing and add it to the list in one tap.
const groupKey = (m) => (m.recipeId ? "r:" + m.recipeId : "t:" + key(m.title || ""));
let places = []; // eating-out places saved without a date yet (meta/places)
function mealGroups() {
  const groups = new Map();
  for (const name of places) groups.set("t:" + key(name), { key: "t:" + key(name), title: name, recipeId: null, count: 0, last: "", out: true, saved: true });
  for (const r of recipes) groups.set("r:" + r.id, { key: "r:" + r.id, title: r.name, recipeId: r.id, count: 0, last: "" });
  for (const m of plan) {
    if (m.recipeId && !recipeById(m.recipeId)) continue;
    const k = groupKey(m);
    if (!groups.has(k)) groups.set(k, { key: k, title: mealTitle(m), recipeId: m.recipeId || null, count: 0, last: "" });
    const g = groups.get(k);
    g.count++;
    if (m.date >= g.last) { g.last = m.date; g.out = isOut(m) || (g.saved && !g.count); }
  }
  return [...groups.values()];
}
const missingFor = (r) => (r.ingredients || []).filter((i) => stockOf(i.name) === "need");
async function addMissing(r) {
  const miss = missingFor(r);
  for (const ing of miss) await addToList(ing.name, 1);
  toast(miss.length ? `Added ${miss.length} item${miss.length === 1 ? "" : "s"} for ${r.name}` : `You have everything for ${r.name}`);
}
$("meal-search").oninput = () => renderRecipes();
let mealFilter = localStorage.getItem("mealFilter2") || "home";
function syncMealFilter() {
  document.querySelectorAll("#meal-filter button").forEach((b) => b.classList.toggle("active", b.dataset.f === mealFilter));
}
document.querySelectorAll("#meal-filter button").forEach((b) => {
  b.onclick = () => { mealFilter = b.dataset.f; localStorage.setItem("mealFilter2", mealFilter); syncMealFilter(); renderRecipes(); };
});
syncMealFilter();
$("add-place-btn").onclick = () => {
  const name = input(""); name.placeholder = "e.g. Chipotle, Pizza delivery"; name.autocapitalize = "words";
  const save = el("button", "primary wide", "Add place");
  save.onclick = async () => {
    const n = cap(clean(name.value));
    if (!n) return;
    if (mealGroups().some((g) => key(g.title) === key(n))) { toast(`${n} is already in your meals`); return; }
    await setDoc(doc(db, "meta", "places"), { list: [...places, n] });
    closeSheet();
    toast(`Added ${n}`);
  };
  openSheet([el("h2", "", "Add an eating-out place"), label("Name", name), save]);
};
function renderRecipes() {
  // Recipe buttons only make sense for home cooking.
  $("new-recipe-btn").hidden = $("photo-recipe-btn").hidden = mealFilter === "out";
  $("add-place-btn").hidden = mealFilter === "home";
  const q = key($("meal-search").value || "");
  const list = mealGroups().filter((g) => !q || key(g.title).includes(q))
    .filter((g) => mealFilter === "all" || (mealFilter === "out") === !!g.out)
    .sort((a, b) => b.count - a.count || a.title.localeCompare(b.title));
  $("recipes").replaceChildren(...list.map((g) => {
    const r = g.recipeId ? recipeById(g.recipeId) : null;
    const li = el("li", "row meal-row");
    const b = el("button", "name");
    b.append(el("span", "", g.title));
    const picked = g.count ? `Picked ${g.count}×` : "Not picked yet";
    let info;
    if (r) {
      const ings = r.ingredients || [];
      const need = missingFor(r).length;
      const listed = ings.filter((i) => stockOf(i.name) === "list").length;
      info = !ings.length ? "No ingredients" : need ? `Need ${need} of ${ings.length}` : listed ? "Rest is on the list" : "You have everything";
    } else info = g.out ? "🍴 Eating out" : "No recipe";
    b.append(el("small", "muted", `${picked} · ${info}`));
    b.onclick = () => (r ? viewRecipe(r) : planAgainSheet(g));
    li.append(b);
    if (r && missingFor(r).length) {
      const add = el("button", "add-missing", "+ List");
      add.setAttribute("aria-label", `Add the ${missingFor(r).length} missing ingredients for ${g.title} to the list`);
      add.onclick = () => addMissing(r);
      li.append(add);
    }
    return li;
  }));
  const empty = $("recipes-empty");
  empty.hidden = list.length > 0;
  empty.textContent = q ? `No meals match "${$("meal-search").value}".`
    : mealFilter === "out" ? "No eating-out places yet. Tap + Add a place."
    : "No meals yet. Add a recipe, or plan a meal in the Plan tab.";
}
$("new-recipe-btn").onclick = () => editRecipe(null);

// ---------- Recipe from a photo (Gemini, via Firebase AI Logic) ----------
// Two separate slots, one for the ingredients and one for the steps. Each slot
// can take a camera shot or a picture from the gallery. Each slot is read on its
// own (in parallel), which is more reliable than one call with mixed pages.
const photos = { ingredients: [], steps: [] };
function pickPhoto(slot, camera) {
  const inp = document.createElement("input");
  inp.type = "file";
  inp.accept = "image/*";
  if (camera) inp.setAttribute("capture", "environment"); // opens the camera directly
  else inp.multiple = true;
  inp.onchange = () => {
    photos[slot].push(...(inp.files || []));
    showPhotoTray();
  };
  inp.click();
}
$("photo-recipe-btn").onclick = () => { photos.ingredients = []; photos.steps = []; showPhotoTray(); };

function photoSlot(slot, title, hint) {
  const box = el("div", "photo-slot");
  box.append(el("h3", "", title), el("p", "muted small", hint));
  if (photos[slot].length) {
    const tray = el("div", "thumbs");
    photos[slot].forEach((f, i) => {
      const wrap = el("div", "thumb");
      const img = el("img");
      img.src = URL.createObjectURL(f);
      img.alt = `${title} photo ${i + 1}`;
      const rm = el("button", "thumb-x", "✕");
      rm.setAttribute("aria-label", `Remove ${title.toLowerCase()} photo ${i + 1}`);
      rm.onclick = () => { photos[slot].splice(i, 1); showPhotoTray(); };
      wrap.append(img, rm);
      tray.append(wrap);
    });
    box.append(tray);
  }
  const row = el("div", "photo-btns");
  const cam = el("button", "", "📷 Take photo");
  cam.onclick = () => pickPhoto(slot, true);
  const gal = el("button", "", "🖼️ From gallery");
  gal.onclick = () => pickPhoto(slot, false);
  row.append(cam, gal);
  box.append(row);
  return box;
}

function showPhotoTray() {
  const n = photos.ingredients.length + photos.steps.length;
  const go = el("button", "primary wide", "Read recipe");
  go.onclick = () => (n ? readPending() : toast("Add a photo of the ingredients or steps first"));
  openSheet([
    el("h2", "", "Recipe from photos"),
    photoSlot("ingredients", "Ingredients", "A photo of the ingredient list."),
    photoSlot("steps", "Steps", "Optional. A photo of the directions."),
    go,
  ]);
}

async function readPending() {
  const progress = showProgress();
  try {
    const recipe = await readRecipePhotos(photos.ingredients.slice(), photos.steps.slice(), progress.step);
    progress.done();
    if (!recipe.ingredients?.length && !recipe.steps) throw new Error("Nothing readable found in those photos.");
    photos.ingredients = []; photos.steps = [];
    editRecipe(null, recipe);
  } catch (err) {
    console.error(err);
    progress.done();
    const retry = el("button", "wide", "Back to photos");
    retry.onclick = () => showPhotoTray();
    openSheet([
      el("h2", "", "Couldn't read the recipe"),
      el("p", "muted", "Try again with the page fully in frame and good light. " + (err.message || "")),
      retry,
    ]);
  }
}

let aiModel;
async function getRecipeModel() {
  if (aiModel) return aiModel;
  const [{ initializeAppCheck, ReCaptchaEnterpriseProvider }, { getAI, getGenerativeModel, GoogleAIBackend, Schema }] =
    await Promise.all([import(SDK + "firebase-app-check.js"), import(SDK + "firebase-ai.js")]);
  // Proves to Google that requests come from this app, not a bot.
  initializeAppCheck(fb, { provider: new ReCaptchaEnterpriseProvider(recaptchaSiteKey), isTokenAutoRefreshEnabled: true });
  const ai = getAI(fb, { backend: new GoogleAIBackend() });
  aiModel = getGenerativeModel(ai, {
    model: "gemini-4-hydrogen",
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: Schema.object({
        properties: {
          name: Schema.string(),
          ingredients: Schema.array({
            items: Schema.object({
              properties: { name: Schema.string(), note: Schema.string() },
              optionalProperties: ["note"],
            }),
          }),
          steps: Schema.string(),
        },
        optionalProperties: ["steps"],
      }),
    },
  });
  return aiModel;
}

// Progress sheet. Gemini doesn't report how far along it is, so the bar moves
// through the real steps (prepare photo, connect, read) and, while Gemini reads,
// creeps toward 95% based on how long it usually takes.
function showProgress() {
  const bar = el("div", "progress-fill");
  const track = el("div", "progress");
  track.setAttribute("role", "progressbar");
  track.setAttribute("aria-label", "Reading the recipe");
  track.append(bar);
  const label = el("p", "muted", "Getting the photo ready…");
  openSheet([el("h2", "", "Reading the recipe"), track, label]);
  let pct = 0, timer;
  const set = (v) => { pct = v; bar.style.width = v + "%"; track.setAttribute("aria-valuenow", String(Math.round(v))); };
  set(5);
  return {
    step(name) {
      clearInterval(timer);
      if (name === "prepared") { set(20); label.textContent = "Connecting…"; }
      if (name === "reading") {
        set(30); label.textContent = "Reading ingredients and steps…";
        const start = Date.now();
        // Eases toward 95% over roughly 15 seconds.
        timer = setInterval(() => set(30 + 65 * (1 - Math.exp(-(Date.now() - start) / 6000))), 200);
      }
    },
    done() { clearInterval(timer); set(100); },
  };
}

async function readRecipePhotos(ingFiles, stepFiles, step = () => {}) {
  const prep = (files) => Promise.all(files.map((f) => shrinkImage(f, 1600)));
  const [ingImgs, stepImgs] = await Promise.all([prep(ingFiles), prep(stepFiles)]);
  step("prepared");
  const model = await getRecipeModel();
  step("reading");
  const ask = (text, imgs) =>
    model.generateContent([text, ...imgs.map((data) => ({ inlineData: { mimeType: "image/jpeg", data } }))])
      .then((r) => JSON.parse(r.response.text()));
  const ingPrompt =
    "This photo shows the ingredients of a recipe (it may be one of several pages). Return the recipe's name and ingredients. " +
    "For each ingredient, 'name' is what you'd write on a grocery list: short, capitalized, no amounts " +
    "(for example 'Flour', 'Chicken breast', 'Garlic'). Put the amount and any prep in 'note' " +
    "(for example '2 cups', '1 lb, diced'). Leave out water. If there's no title, make a short one. " +
    "If the photo also shows the steps, put them in 'steps', one step per line, without numbers or bullets.";
  const stepPrompt =
    "This photo shows the directions of a recipe (it may be one of several pages). Put the method in 'steps', one step per line in order, " +
    "without numbers or bullets. Return an empty ingredients list unless ingredients are clearly listed. Give the recipe's name if shown, otherwise a short one.";
  const [ing, st] = await Promise.all([
    ingImgs.length ? ask(ingPrompt, ingImgs) : null,
    stepImgs.length ? ask(stepPrompt, stepImgs) : null,
  ]);
  return {
    name: (ing && ing.name) || (st && st.name) || "Recipe",
    ingredients: (ing ? ing.ingredients : st.ingredients) || [],
    steps: (st && st.steps) || (ing && ing.steps) || "",
  };
}

// Phone photos are huge; shrink to keep it quick. Returns base64 JPEG.
async function shrinkImage(file, max = 1600) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.85).split(",")[1];
}

// Mark an ingredient as in the house (true) or used up (false).
async function setHave(name, have) {
  const it = matchItem(name);
  if (have) {
    if (it) await updateDoc(doc(db, "items", it.id), { lastBought: serverTimestamp() });
    else await addDoc(collection(db, "items"), {
      name: cap(clean(name)), key: key(name), qty: 1, onList: false, addedAt: null, category: guessCategory(name),
      lastBought: serverTimestamp(), timesBought: 0, timesAdded: 0,
    });
  } else if (it) {
    await updateDoc(doc(db, "items", it.id), { lastBought: null });
  }
}

// Matches a recipe ingredient to a saved item, ignoring case and simple plurals
// ("Eggs" matches "Egg", "Tomatoes" matches "Tomato").
const singular = (k) => k.replace(/(oes|ies|es|s)$/, (m) => (m === "ies" ? "y" : m === "oes" ? "o" : m === "es" ? "e" : ""));
function matchItem(name) {
  const k = key(name);
  return items.find((i) => i.key === k) || items.find((i) => singular(i.key) === singular(k)) || null;
}
// What we know about an ingredient: "list" (on the shopping list),
// "have" (bought and not re-added since, so you should still have it), or "need".
function stockOf(name) {
  const it = matchItem(name);
  if (it?.onList) return "list";
  if (it && it.lastBought) return "have";
  return "need";
}

function viewRecipe(r) {
  const checks = [];
  const ul = el("ul", "ingredients");
  const render = () => {
    ul.replaceChildren();
    checks.length = 0;
    for (const ing of r.ingredients || []) {
      const st = stockOf(ing.name);
      const li = el("li");
      const lab = el("label");
      const cb = input("", "checkbox");
      cb.checked = st === "need";
      checks.push([cb, ing]);
      const text = el("span", "ing-text");
      text.append(el("span", "", cap(ing.name)));
      if (ing.note) text.append(el("small", "muted", " " + ing.note));
      lab.append(cb, text);
      li.append(lab);
      if (st === "list") li.append(el("span", "badge badge-list", "On list"));
      else {
        // Tap to say you have it (or that you're out).
        const b = el("button", "badge " + (st === "have" ? "badge-have" : "badge-need"), st === "have" ? "✓ Have it" : "Have it?");
        b.setAttribute("aria-pressed", String(st === "have"));
        b.onclick = async (e) => {
          e.preventDefault();
          b.disabled = true;
          try { await setHave(ing.name, st !== "have"); }
          catch (err) { toast("Couldn't save: " + (err.code || err.message)); }
          render();
        };
        li.append(b);
      }
      ul.append(li);
    }
    const have = (r.ingredients || []).filter((i) => stockOf(i.name) === "have").length;
    const listed = (r.ingredients || []).filter((i) => stockOf(i.name) === "list").length;
    summary.textContent = `You have ${have} of ${(r.ingredients || []).length}` + (listed ? `, ${listed} already on the list` : "") + ". Only ticked items get added.";
  };
  const summary = el("p", "muted small");
  render();
  const add = el("button", "primary wide", "Add ticked items to list");
  add.onclick = async () => {
    const chosen = checks.filter(([cb]) => cb.checked).map(([, ing]) => ing);
    let added = 0;
    for (const ing of chosen) {
      const existing = findItem(ing.name);
      if (!existing?.onList) { await addToList(ing.name, 1); added++; }
    }
    closeSheet();
    const skipped = chosen.length - added;
    toast(`Added ${added} item${added === 1 ? "" : "s"}` + (skipped ? ` (${skipped} already on the list)` : ""));
  };
  const steps = el("ul", "steps");
  for (const line of stepLines(r.steps)) steps.append(el("li", "", line));
  const edit = el("button", "wide", "Edit recipe");
  edit.onclick = () => editRecipe(r);
  const g = mealGroups().find((x) => x.key === "r:" + r.id) || { key: "r:" + r.id, title: r.name, recipeId: r.id, count: 0, last: "" };
  const planBtn = el("button", "wide", g.count ? `Plan a day · picked ${g.count}×` : "Plan it for a day");
  planBtn.onclick = () => planAgainSheet(g);
  openSheet([
    el("h2", "", r.name),
    summary,
    ul, add, planBtn,
    ...(r.steps ? [el("h3", "", "Steps"), steps] : []),
    edit,
  ]);
}

// Recipe steps are saved as text, one step per line. Older recipes may have
// numbered lines ("1. Boil water"), bullets, or all steps run together on one
// line, so this splits them into clean steps and drops the old numbers. The
// recipe view then shows them as a bulleted list.
function stepLines(text) {
  let lines = String(text || "").split(/\n+/);
  // One long line like "1. Boil water. 2. Add pasta." -> split at each number.
  if (lines.filter((l) => l.trim()).length === 1 && /(^|\s)(step\s*)?\d+[.):]\s/i.test(lines[0]))
    lines = lines[0].split(/(?<!step)\s+(?=(?:step\s*)?\d+[.):]\s)/i);
  return lines
    .map((l) => l.replace(/^\s*(?:step\s*\d+\s*[:.)-]?|\d+\s*[.):-]|[-*•·–]+)\s*/i, "").trim())
    .filter(Boolean);
}

// r = saved recipe being edited; draft = a new recipe filled in for you (e.g. from a photo).
function editRecipe(r, draft) {
  const src = r || draft;
  const name = input(src?.name || "");
  const ings = el("textarea"); ings.rows = 8;
  ings.value = (src?.ingredients || []).map((i) => (i.note ? `${i.name} - ${i.note}` : i.name)).join("\n");
  ings.placeholder = "One per line, e.g.\nChicken breast - 2 lbs\nRice\nOnion - 1 large";
  const steps = el("textarea"); steps.rows = 8; steps.value = stepLines(src?.steps).join("\n");
  steps.placeholder = "One step per line (optional), e.g.\nBrown the chicken\nAdd the rice and broth";
  const save = el("button", "primary wide", "Save recipe");
  save.onclick = async () => {
    const data = {
      name: clean(name.value) || "Untitled recipe",
      ingredients: ings.value.split("\n").map(parseIngredient).filter(Boolean),
      steps: stepLines(steps.value).join("\n"),
    };
    if (r) { await updateDoc(doc(db, "recipes", r.id), data); closeSheet(); }
    else {
      const ref = await addDoc(collection(db, "recipes"), { ...data, createdAt: serverTimestamp() });
      // Go straight to the recipe so you can add its ingredients to the list.
      if (draft) viewRecipe({ id: ref.id, ...data }); else closeSheet();
    }
  };
  const parts = [
    el("h2", "", r ? "Edit recipe" : draft ? "Check the recipe" : "New recipe"),
    ...(draft ? [el("p", "muted small", "Read from your photo. Fix anything that looks off, then save.")] : []),
    label("Name", name),
    label("Ingredients", ings),
    el("p", "muted small", "Anything after a dash ( - ) is just a note, so only the part before it goes on the shopping list."),
    label("Steps", steps),
    save,
  ];
  if (r) {
    const del = el("button", "danger wide", "Delete recipe");
    del.onclick = () => {
      if (del.dataset.armed) { deleteDoc(doc(db, "recipes", r.id)); closeSheet(); }
      else { del.dataset.armed = 1; del.textContent = "Tap again to delete for good"; }
    };
    parts.push(del);
  }
  openSheet(parts);
}

function parseIngredient(line) {
  line = clean(line);
  if (!line) return null;
  const m = line.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  return m ? { name: m[1], note: m[2] } : { name: line, note: "" };
}

// ---------- Meal plan ----------
// Each planned meal is a document in "plan": a date (YYYY-MM-DD) plus either a
// recipe or just a typed name ("Leftovers", "Pizza night").
const pad2 = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const fromYmd = (s) => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); };
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const weekStart = (d) => addDays(d, -d.getDay()); // weeks start on Sunday
const todayYmd = () => ymd(new Date());

let planView = localStorage.getItem("planView") || "week";
if (planView === "history") planView = "week"; // History now lives in the Meals tab
const startOfToday = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), d.getDate()); };
// Week view: the first of the 7 days shown (starts at today). Month view: any day in the month.
let planAnchor = startOfToday();

// Week view style: "calendar" (7 columns) or "list" (one row per day). Remembered per phone.
let weekStyle = localStorage.getItem("weekStyle2") || "list";
document.querySelectorAll("#week-style button").forEach((b) => {
  b.onclick = () => { weekStyle = b.dataset.style; localStorage.setItem("weekStyle2", weekStyle); syncPlanToggle(); renderPlan(); };
});

function syncPlanToggle() {
  document.querySelectorAll("#week-style button").forEach((b) => b.classList.toggle("active", b.dataset.style === weekStyle));
  $("week-style").hidden = planView !== "week";
  document.querySelectorAll("#plan-view-toggle button").forEach((b) => b.classList.toggle("active", b.dataset.view === planView));
  $("plan-shop").textContent = planView === "week" ? "Shop for this week" : "Shop for this month";
  $("plan-cal").hidden = planView === "history";
  $("plan-history").hidden = planView !== "history";
}
document.querySelectorAll("#plan-view-toggle button").forEach((b) => {
  b.onclick = () => { planView = b.dataset.view; planAnchor = startOfToday(); localStorage.setItem("planView", planView); syncPlanToggle(); renderPlan(); };
});
syncPlanToggle();
$("plan-prev").onclick = () => { planAnchor = planView === "week" ? addDays(planAnchor, -7) : new Date(planAnchor.getFullYear(), planAnchor.getMonth() - 1, 1); renderPlan(); };
$("plan-next").onclick = () => { planAnchor = planView === "week" ? addDays(planAnchor, 7) : new Date(planAnchor.getFullYear(), planAnchor.getMonth() + 1, 1); renderPlan(); };
$("plan-today").onclick = () => { planAnchor = startOfToday(); renderPlan(); };

// The dates currently on screen, as [first, last] YYYY-MM-DD strings.
function planRange() {
  if (planView === "week") { const s = planAnchor; return [ymd(s), ymd(addDays(s, 6))]; }
  const first = new Date(planAnchor.getFullYear(), planAnchor.getMonth(), 1);
  const last = new Date(planAnchor.getFullYear(), planAnchor.getMonth() + 1, 0);
  return [ymd(first), ymd(last)];
}
const mealsOn = (date) => plan.filter((m) => m.date === date)
  .sort((a, b) => (a.createdAt?.seconds ?? 9e9) - (b.createdAt?.seconds ?? 9e9));
const recipeById = (id) => recipes.find((r) => r.id === id);
const mealTitle = (m) => (m.recipeId ? recipeById(m.recipeId)?.name : null) || m.title || "Meal";
// Eating out (restaurant or takeout): a typed meal with out: true. Shown with a 🍴.
const isOut = (m) => !m.recipeId && !!m.out;
const mealLabel = (m) => (isOut(m) ? "🍴 " : "") + mealTitle(m);

function mealChip(m) {
  const b = el("button", "meal" + (m.recipeId ? " meal-recipe" : ""), mealLabel(m));
  b.onclick = () => mealSheet(m);
  return b;
}

// History: every meal you've planned, most picked first.
function renderHistory() {
  const outer = $("plan-history");
  // The search box is created once and kept, so typing doesn't lose focus.
  let search = $("history-search");
  if (!search) {
    search = input("", "search");
    search.id = "history-search";
    search.placeholder = "Search meals…";
    search.setAttribute("aria-label", "Search meal history");
    search.oninput = () => renderHistory();
    outer.replaceChildren(search, el("div"));
  }
  const box = outer.lastChild;
  const q = key(search.value || "");
  const groups = new Map(); // recipe id or typed name -> { title, recipeId, count, last }
  for (const m of plan) {
    const k = m.recipeId ? "r:" + m.recipeId : "t:" + key(m.title || "");
    if (!groups.has(k)) groups.set(k, { key: k, title: mealTitle(m), recipeId: m.recipeId || null, count: 0, last: "" });
    const g = groups.get(k);
    g.count++;
    if (m.date >= g.last) { g.last = m.date; g.out = isOut(m); }
  }
  const list = [...groups.values()].sort((a, b) => b.count - a.count || b.last.localeCompare(a.last))
    .filter((g) => !q || key(g.title).includes(q));
  if (!list.length && q) { box.replaceChildren(el("p", "empty", `No meals match "${search.value}".`)); return; }
  if (!list.length) { box.replaceChildren(el("p", "empty", "Nothing planned yet. Meals you plan will show up here, most picked first.")); return; }
  const today = todayYmd();
  const ul = el("ul", "rows");
  for (const g of list) {
    const li = el("li", "row");
    const b = el("button", "name");
    b.append(el("span", "", (g.recipeId ? "📖 " : "") + g.title));
    const when = g.last > today ? "next on " : "last on ";
    b.append(el("small", "muted", `Picked ${g.count} time${g.count === 1 ? "" : "s"} · ${when}${fromYmd(g.last).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`));
    b.onclick = () => planAgainSheet(g);
    li.append(b);
    ul.append(li);
  }
  box.replaceChildren(el("p", "muted small", "Tap a meal to plan it again."), ul);
}

// Every planned date for one history entry (a recipe or a typed meal).
const mealsInGroup = (k) => plan.filter((m) => (m.recipeId ? "r:" + m.recipeId : "t:" + key(m.title || "")) === k)
  .sort((a, b) => b.date.localeCompare(a.date));

function planAgainSheet(g) {
  const date = input(todayYmd(), "date");
  const go = el("button", "primary wide", "Add to plan");
  go.onclick = () => { if (date.value) saveMeal(date.value, g.recipeId ? { recipeId: g.recipeId, title: g.title } : g.out ? { title: g.title, out: true } : { title: g.title }); };
  const parts = [el("h2", "", g.title), label("Which day?", date), go];
  const r = g.recipeId ? recipeById(g.recipeId) : null;
  if (r) { const open = el("button", "wide", "Open recipe"); open.onclick = () => viewRecipe(r); parts.push(open); }
  // Dates it was planned, each deletable. Deleting removes it everywhere
  // (history, week and month views, and the export).
  const ms = mealsInGroup(g.key);
  const fmtD = (d) => fromYmd(d).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
  const ul = el("ul", "rows");
  for (const m of ms) {
    const li = el("li", "row");
    li.append(el("span", "name", fmtD(m.date)));
    const x = el("button", "icon", "✕");
    x.setAttribute("aria-label", `Delete ${g.title} on ${fmtD(m.date)}`);
    x.onclick = async () => {
      const { id, ...data } = m;
      await deleteDoc(doc(db, "plan", id));
      toast(`Deleted ${g.title} on ${fmtD(m.date)}`, "Undo", () => addDoc(collection(db, "plan"), data));
      const left = mealsInGroup(g.key);
      if (left.length) planAgainSheet({ ...g, count: left.length }); else closeSheet();
    };
    li.append(x);
    ul.append(li);
  }
  if (g.saved && places.includes(g.title)) {
    const rmPlace = el("button", "danger wide", "Remove this place");
    rmPlace.onclick = async () => {
      await setDoc(doc(db, "meta", "places"), { list: places.filter((x) => x !== g.title) });
      closeSheet(); toast(`Removed ${g.title}`);
    };
    parts.push(rmPlace);
  }
  if (!g.recipeId && ms.length) {
    // Switch every date of this meal between home and eating out.
    const flip = el("button", "wide", g.out ? "🏠 Mark as a home meal" : "🍴 Mark as eating out");
    flip.onclick = async () => {
      await Promise.all(ms.map((m) => updateDoc(doc(db, "plan", m.id), { out: !g.out })));
      toast(`${g.title}: ${g.out ? "home meal" : "eating out"}`);
      planAgainSheet({ ...g, out: !g.out });
    };
    parts.push(flip);
  }
  parts.push(el("h3", "", `Planned ${ms.length} time${ms.length === 1 ? "" : "s"}`), ul);
  if (ms.length > 1) {
    const all = el("button", "danger wide", `Delete all ${ms.length} from history`);
    let armed = false;
    all.onclick = async () => {
      if (!armed) { armed = true; all.textContent = "Tap again to delete all"; return; }
      await Promise.all(ms.map((m) => deleteDoc(doc(db, "plan", m.id))));
      closeSheet();
      toast(`Deleted ${g.title} from history`);
    };
    parts.push(all);
  }
  openSheet(parts);
}

function renderPlan() {
  if (!$("plan-body")) return;
  if (planView === "history") { renderHistory(); return; }
  const body = $("plan-body");
  const fmt = (d, o) => d.toLocaleDateString(undefined, o);
  if (planView === "week" && weekStyle === "list") {
    const s = planAnchor;
    $("plan-label").textContent = `${fmt(s, { month: "short", day: "numeric" })} – ${fmt(addDays(s, 6), { month: "short", day: "numeric" })}`;
    const days = [];
    for (let i = 0; i < 7; i++) {
      const d = addDays(s, i), k = ymd(d);
      const past = k < todayYmd();
      const row = el("div", "day" + (k === todayYmd() ? " today" : "") + (past ? " past" : ""));
      const head = el("div", "day-head");
      head.append(el("span", "day-name", k === todayYmd() ? "Today" : fmt(d, { weekday: "long" })), el("span", "muted small", fmt(d, { month: "short", day: "numeric" })));
      const meals = el("div", "day-meals");
      for (const m of mealsOn(k)) meals.append(mealChip(m));
      if (!past) {
        const add = el("button", "meal-add", "+ Add meal");
        add.setAttribute("aria-label", `Add a meal on ${fmt(d, { weekday: "long", month: "long", day: "numeric" })}`);
        add.onclick = () => addMealSheet(k);
        meals.append(add);
      }
      row.append(head, meals);
      days.push(row);
    }
    body.replaceChildren(...days);
  } else if (planView === "week") {
    const s = planAnchor;
    $("plan-label").textContent = `${fmt(s, { month: "short", day: "numeric" })} – ${fmt(addDays(s, 6), { month: "short", day: "numeric" })}`;
    const grid = el("div", "week");
    for (let i = 0; i < 7; i++) {
      const d = addDays(s, i), k = ymd(d);
      const past = k < todayYmd();
      const cell = el("button", "week-cell" + (k === todayYmd() ? " today" : "") + (past ? " past" : ""));
      const head = el("span", "week-head");
      head.append(el("span", "week-dow", k === todayYmd() ? "Today" : fmt(d, { weekday: "short" })), el("span", "week-num", String(d.getDate())));
      cell.append(head);
      const meals = mealsOn(k);
      for (const m of meals) cell.append(el("span", "week-meal" + (m.recipeId ? " is-recipe" : ""), mealLabel(m)));
      if (!past) cell.append(el("span", "week-add", "+"));
      cell.setAttribute("aria-label", `${fmt(d, { weekday: "long", month: "long", day: "numeric" })}, ${meals.length} meal${meals.length === 1 ? "" : "s"}`);
      cell.onclick = () => (meals.length || past ? daySheet(k) : addMealSheet(k));
      grid.append(cell);
    }
    body.replaceChildren(grid);
  } else {
    const first = new Date(planAnchor.getFullYear(), planAnchor.getMonth(), 1);
    $("plan-label").textContent = fmt(first, { month: "long", year: "numeric" });
    const grid = el("div", "month");
    for (const n of ["S", "M", "T", "W", "T", "F", "S"]) grid.append(el("div", "month-dow", n));
    const start = weekStart(first);
    const lastDay = new Date(first.getFullYear(), first.getMonth() + 1, 0);
    const end = addDays(weekStart(lastDay), 6);
    for (let d = start; d <= end; d = addDays(d, 1)) {
      const key = ymd(d);
      const cell = el("button", "month-cell" + (d.getMonth() !== first.getMonth() ? " other" : "") + (key === todayYmd() ? " today" : "") + (key < todayYmd() ? " past" : ""));
      const meals = mealsOn(key);
      cell.append(el("span", "month-num", String(d.getDate())));
      for (const m of meals.slice(0, 2)) cell.append(el("span", "month-meal", mealLabel(m)));
      if (meals.length > 2) cell.append(el("span", "month-more", `+${meals.length - 2} more`));
      cell.setAttribute("aria-label", `${fmt(d, { weekday: "long", month: "long", day: "numeric" })}, ${meals.length} meal${meals.length === 1 ? "" : "s"}`);
      cell.onclick = () => daySheet(key);
      grid.append(cell);
    }
    body.replaceChildren(grid);
  }
}

// One day's meals (from the month view).
function daySheet(date) {
  const d = fromYmd(date);
  const list = el("div", "day-meals");
  for (const m of mealsOn(date)) list.append(mealChip(m));
  const parts = [el("h2", "", d.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })), list];
  if (date >= todayYmd()) {
    const add = el("button", "primary wide", "+ Add meal");
    add.onclick = () => addMealSheet(date);
    parts.push(add);
  } else if (!mealsOn(date).length) parts.push(el("p", "muted", "Nothing was planned this day."));
  openSheet(parts);
}

// Pick a recipe or type a meal for a date.
function addMealSheet(date) {
  const d = fromYmd(date);
  const search = input("", "search"); search.placeholder = "Search recipes…";
  const ul = el("ul", "rows");
  const typed = input(""); typed.placeholder = "e.g. Leftovers, Chipotle, Pizza"; typed.autocapitalize = "words";
  const addTyped = el("button", "wide", "🏠 Home meal");
  const addOut = el("button", "wide", "🍴 Eating out");
  // Meals you've typed before, most recent first, for quick re-use.
  const seen = new Map(); // title -> most recent entry
  for (const m of plan.filter((m) => !m.recipeId && m.title).sort((a, b) => (b.createdAt?.seconds ?? 0) - (a.createdAt?.seconds ?? 0)))
    if (!seen.has(m.title)) seen.set(m.title, m);
  const past = [...seen.values()].slice(0, 10);
  const chips = el("div", "chips");
  for (const m of past) {
    const c = el("button", "chip", mealLabel(m));
    c.onclick = () => saveMeal(date, m.out ? { title: m.title, out: true } : { title: m.title });
    chips.append(c);
  }

  // Recipes, the ones you plan most often first.
  const usage = (r) => plan.filter((m) => m.recipeId === r.id).length;
  const draw = () => {
    const q = key(search.value);
    const list = recipes.filter((r) => !q || key(r.name).includes(q))
      .sort((a, b) => usage(b) - usage(a) || a.name.localeCompare(b.name));
    ul.replaceChildren(...list.map((r) => {
      const li = el("li", "row");
      const b = el("button", "name");
      b.append(el("span", "", r.name));
      b.append(el("small", "muted", `${(r.ingredients || []).length} ingredients`));
      b.onclick = () => saveMeal(date, { recipeId: r.id, title: r.name });
      li.append(b);
      return li;
    }));
    if (!list.length) ul.replaceChildren(el("li", "empty", recipes.length ? "No recipes match." : "No recipes yet. Type a meal below."));
  };
  search.oninput = draw;
  draw();
  addTyped.onclick = () => { const t = cap(clean(typed.value)); if (t) saveMeal(date, { title: t }); };
  addOut.onclick = () => { const t = cap(clean(typed.value)); if (t) saveMeal(date, { title: t, out: true }); };
  const typedBtns = el("div", "photo-btns"); typedBtns.append(addTyped, addOut);
  openSheet([
    el("h2", "", "Add a meal · " + d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })),
    el("h3", "", "From your recipes"), search, ul,
    el("h3", "", "Or type a meal or restaurant"), ...(past.length ? [chips] : []), typed, typedBtns,
  ]);
}

async function saveMeal(date, meal) {
  await addDoc(collection(db, "plan"), { date, ...meal, createdAt: serverTimestamp() });
  closeSheet();
  toast(`Planned ${meal.title} for ${fromYmd(date).toLocaleDateString(undefined, { weekday: "long" })}`);
}

// A planned meal: open its recipe, move it, or remove it.
function mealSheet(m) {
  const r = m.recipeId ? recipeById(m.recipeId) : null;
  const date = input(m.date, "date");
  const move = el("button", "wide", "Move to this date");
  move.onclick = async () => { if (date.value) { await updateDoc(doc(db, "plan", m.id), { date: date.value }); closeSheet(); } };
  const rm = el("button", "danger wide", "Remove from plan");
  rm.onclick = async () => { await deleteDoc(doc(db, "plan", m.id)); closeSheet(); toast(`Removed ${mealTitle(m)}`); };
  const parts = [el("h2", "", mealLabel(m)),
    el("p", "muted small", fromYmd(m.date).toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" }))];
  if (r) { const open = el("button", "primary wide", "Open recipe"); open.onclick = () => viewRecipe(r); parts.push(open); }
  parts.push(label("Date", date), move, rm);
  openSheet(parts);
}

// Everything the planned recipes need for the week/month on screen,
// merged, with what you have or already listed unticked.
$("plan-shop").onclick = () => {
  const [from, to] = planRange();
  const meals = plan.filter((m) => m.date >= from && m.date <= to && m.recipeId && recipeById(m.recipeId));
  if (!meals.length) { toast("No recipes planned in this " + planView + " yet"); return; }
  const need = new Map(); // ingredient key -> { name, recipes: Set }
  for (const m of meals) {
    const r = recipeById(m.recipeId);
    for (const ing of r.ingredients || []) {
      const k = singular(key(ing.name));
      if (!need.has(k)) need.set(k, { name: ing.name, recipes: new Set() });
      need.get(k).recipes.add(r.name);
    }
  }
  const checks = [];
  const ul = el("ul", "ingredients");
  const entries = [...need.values()].sort((a, b) => CAT_NAMES.indexOf(guessCategory(a.name)) - CAT_NAMES.indexOf(guessCategory(b.name)));
  for (const n of entries) {
    const st = stockOf(n.name);
    const li = el("li");
    const lab = el("label");
    const cb = input("", "checkbox"); cb.checked = st === "need";
    checks.push([cb, n]);
    const text = el("span", "ing-text");
    text.append(el("span", "", cap(n.name)), el("small", "muted", " for " + [...n.recipes].join(", ")));
    lab.append(cb, text);
    li.append(lab);
    if (st === "list") li.append(el("span", "badge badge-list", "On list"));
    if (st === "have") li.append(el("span", "badge badge-have", "✓ Have it"));
    ul.append(li);
  }
  const add = el("button", "primary wide", "Add ticked items to list");
  add.onclick = async () => {
    const chosen = checks.filter(([cb]) => cb.checked).map(([, n]) => n);
    for (const n of chosen) await addToList(n.name, 1);
    closeSheet();
    toast(`Added ${chosen.length} item${chosen.length === 1 ? "" : "s"} to the list`);
  };
  const recipeNames = [...new Set(meals.map((m) => mealTitle(m)))];
  openSheet([
    el("h2", "", planView === "week" ? "Shopping for this week" : "Shopping for this month"),
    el("p", "muted small", `${recipeNames.length} recipe${recipeNames.length === 1 ? "" : "s"}: ${recipeNames.join(", ")}. Things you have or already listed are unticked.`),
    add, ul,
  ]);
};

// ---------- Menu ----------
$("menu-btn").onclick = () => {
  const out = el("button", "wide", "Sign out");
  out.onclick = () => { closeSheet(); signOut(auth); };
  const exp = el("button", "primary wide", "Export my data");
  exp.onclick = () => exportSheet();
  const sec = el("button", "primary wide", "Store sections");
  sec.onclick = () => sectionsSheet();
  openSheet([
    el("h2", "", "Menu"),
    el("p", "muted small", "Signed in as " + (auth.currentUser?.email || "")),
    sec, exp, out,
  ]);
};

// ---------- Store sections editor ----------
// Add, rename, reorder or remove the sections used by "By aisle".
// Saved to meta/sections so both phones share them. "Other" is always last.
async function saveSections(list) {
  await setDoc(doc(db, "meta", "sections"), { list: list.map(([name, words]) => ({ name, words })) });
}
function sectionsSheet() {
  const list = CATEGORIES.map(([n, w]) => [n, w]);
  const ul = el("ul", "rows sections");
  list.forEach(([name], i) => {
    const li = el("li", "row");
    const count = items.filter((it) => catOf(it) === name).length;
    const txt = el("button", "row-main");
    txt.append(el("span", "", name), el("small", "muted", ` ${count} item${count === 1 ? "" : "s"}`));
    txt.onclick = () => sectionEditSheet(i);
    const up = el("button", "icon", "↑"); up.setAttribute("aria-label", `Move ${name} up`); up.disabled = i === 0;
    up.onclick = async () => { [list[i - 1], list[i]] = [list[i], list[i - 1]]; await saveSections(list); sectionsSheet(); };
    const down = el("button", "icon", "↓"); down.setAttribute("aria-label", `Move ${name} down`); down.disabled = i === list.length - 1;
    down.onclick = async () => { [list[i + 1], list[i]] = [list[i], list[i + 1]]; await saveSections(list); sectionsSheet(); };
    li.append(txt, up, down);
    ul.append(li);
  });
  const add = el("button", "primary wide", "+ Add a section");
  add.onclick = () => sectionEditSheet(-1);
  openSheet([
    el("h2", "", "Store sections"),
    el("p", "muted small", "In the order you walk the store. Tap one to rename it, change its words, or remove it. Use the arrows to reorder. \"Other\" is always last."),
    add, ul,
  ]);
}
function sectionEditSheet(i) {
  const list = CATEGORIES.map(([n, w]) => [n, w]);
  const isNew = i < 0;
  const [oldName, oldWords] = isNew ? ["", ""] : list[i];
  const name = input(oldName);
  const words = el("textarea");
  words.rows = 4;
  words.value = oldWords.split(",").map((x) => x.trim()).filter(Boolean).join(", ");
  const moveBox = input("", "checkbox"); moveBox.checked = true;
  const moveLab = el("label", "check-row"); moveLab.append(moveBox, el("span", "", " Also move saved items that match these words"));
  const save = el("button", "primary wide", isNew ? "Add section" : "Save");
  save.onclick = async () => {
    const n = cap(clean(name.value));
    if (!n) { toast("Give the section a name"); return; }
    if (n.toLowerCase() === OTHER.toLowerCase() || list.some(([x], j) => j !== i && x.toLowerCase() === n.toLowerCase())) {
      toast(`There's already a section called "${n}"`); return;
    }
    const w = words.value.split(/[,\n]/).map((x) => x.trim().toLowerCase()).filter(Boolean).join(",");
    if (isNew) list.push([n, w]); else list[i] = [n, w];
    save.disabled = true;
    try {
      await saveSections(list);
      const jobs = [];
      // Renamed: keep its items with it.
      if (!isNew && oldName !== n) {
        for (const it of items) if (it.category === oldName) jobs.push(updateDoc(doc(db, "items", it.id), { category: n }));
      }
      if (moveBox.checked && w) {
        for (const it of items) if (guessCategory(it.name) === n && catOf(it) !== n && it.category !== oldName)
          jobs.push(updateDoc(doc(db, "items", it.id), { category: n }));
      }
      await Promise.all(jobs);
      toast(isNew ? `Added ${n}` : `Saved ${n}`);
      sectionsSheet();
    } catch (e) {
      console.error(e); save.disabled = false;
      toast("Couldn't save: " + (e.code || e.message));
    }
  };
  const parts = [
    el("h2", "", isNew ? "New section" : "Edit section"),
    label("Name", name),
    label("Words that go here (comma separated)", words),
    el("p", "muted small", "New items with any of these words go in this section, for example \"tylenol, vitamin, bandage\"."),
    moveLab, save,
  ];
  if (!isNew) {
    const rm = el("button", "wide danger", "Remove this section");
    let armed = false;
    rm.onclick = async () => {
      if (!armed) { armed = true; rm.textContent = "Tap again to remove"; return; }
      list.splice(i, 1);
      await saveSections(list);
      const jobs = items.filter((it) => it.category === oldName)
        .map((it) => updateDoc(doc(db, "items", it.id), { category: guessCategory(it.name) }));
      await Promise.all(jobs);
      toast(`Removed ${oldName}. Its items moved to their best match.`);
      sectionsSheet();
    };
    parts.push(rm);
  }
  const back = el("button", "wide", "Back");
  back.onclick = () => sectionsSheet();
  parts.push(back);
  openSheet(parts);
}

// ---------- Export ----------
// Downloads to the phone's Downloads folder. CSV files open in Google Sheets or Excel.
function download(filename, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = el("a"); a.href = url; a.download = filename;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
const csvCell = (v) => {
  let t = v == null ? "" : String(v);
  if (/^[=+\-@]/.test(t)) t = "'" + t; // stop spreadsheets treating text as a formula
  return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
};
const toCsv = (rows) => rows.map((r) => r.map(csvCell).join(",")).join("\r\n");
const tsDate = (t) => (t?.seconds ? ymd(new Date(t.seconds * 1000)) : "");
const stamp = () => todayYmd();

function exportMeals() {
  const rows = [["Date", "Day", "Meal", "Eating out", "From recipe", "Ingredients"]];
  for (const m of [...plan].sort((a, b) => a.date.localeCompare(b.date))) {
    const r = m.recipeId ? recipeById(m.recipeId) : null;
    rows.push([m.date, fromYmd(m.date).toLocaleDateString(undefined, { weekday: "long" }), mealTitle(m), isOut(m) ? "Yes" : "No", r ? "Yes" : "No",
      r ? (r.ingredients || []).map((i) => (i.note ? `${i.name} (${i.note})` : i.name)).join("; ") : ""]);
  }
  download(`meal-history-${stamp()}.csv`, toCsv(rows), "text/csv");
}
function exportItems() {
  const rows = [["Item", "Aisle", "On list now", "Times added to list", "Times bought", "Last bought"]];
  for (const i of [...items].sort((a, b) => a.key.localeCompare(b.key))) {
    rows.push([cap(i.name), catOf(i), i.onList ? "Yes" : "No", i.timesAdded ?? "", i.timesBought ?? 0, tsDate(i.lastBought)]);
  }
  download(`grocery-items-${stamp()}.csv`, toCsv(rows), "text/csv");
}
function exportBackup() {
  const plain = (o) => JSON.parse(JSON.stringify(o, (k, v) => (v && typeof v === "object" && "seconds" in v && "nanoseconds" in v ? new Date(v.seconds * 1000).toISOString() : v)));
  const data = { exported: new Date().toISOString(), items: plain(items), recipes: plain(recipes), plan: plain(plan) };
  download(`groceries-backup-${stamp()}.json`, JSON.stringify(data, null, 2), "application/json");
}

function exportSheet() {
  const b1 = el("button", "wide", "Meal history (spreadsheet)");
  b1.onclick = exportMeals;
  const b2 = el("button", "wide", "Grocery items and buying history (spreadsheet)");
  b2.onclick = exportItems;
  const b3 = el("button", "wide", "Full backup (everything, JSON)");
  b3.onclick = exportBackup;

  // Optional tidy-up. Never automatic; storage is tiny (plain text).
  const cutoff = ymd(addDays(startOfToday(), -365));
  const old = plan.filter((m) => m.date < cutoff);
  const tidy = el("button", "danger wide", `Remove ${old.length} planned meal${old.length === 1 ? "" : "s"} older than a year`);
  tidy.disabled = !old.length;
  tidy.onclick = async () => {
    if (!tidy.dataset.armed) { tidy.dataset.armed = 1; tidy.textContent = "Tap again to remove them for good"; return; }
    for (const m of old) await deleteDoc(doc(db, "plan", m.id));
    closeSheet();
    toast(`Removed ${old.length} old meal${old.length === 1 ? "" : "s"}`);
  };
  openSheet([
    el("h2", "", "Export my data"),
    el("p", "muted small", "Files save to your phone's Downloads. The spreadsheets open in Google Sheets or Excel."),
    b1, b2, b3,
    el("h3", "", "Tidy up (optional)"),
    el("p", "muted small", "You don't need to: all of this is plain text and uses a tiny fraction of the free storage. Export first if you want to keep a copy."),
    tidy,
  ]);
}

// ---------- Little UI helpers ----------
function el(tag, cls = "", text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
function input(value, type = "text") {
  const i = document.createElement("input");
  i.type = type; i.value = value;
  return i;
}
function label(text, control) {
  const l = el("label", "field");
  l.append(el("span", "", text), control);
  return l;
}

function openSheet(children) {
  const s = $("sheet");
  const close = el("button", "icon close", "✕"); close.setAttribute("aria-label", "Close");
  close.onclick = closeSheet;
  // One "back" step per pop-up, so the back gesture closes it.
  if (s.hidden) history.pushState({ tab: currentTab, sheet: true }, "");
  s.replaceChildren(close, ...children);
  s.hidden = false; $("sheet-backdrop").hidden = false;
}
function hideSheet() { $("sheet").hidden = true; $("sheet-backdrop").hidden = true; }
function closeSheet() {
  if ($("sheet").hidden) return;
  hideSheet();
  // Remove the pop-up's "back" step without acting on it.
  if (history.state?.sheet) { ignoreNextPop = true; history.back(); }
}
$("sheet-backdrop").onclick = closeSheet;

let toastTimer;
function toast(text, btnText, onBtn) {
  $("toast-text").textContent = text;
  const b = $("toast-btn");
  b.hidden = !btnText; b.textContent = btnText || "";
  b.onclick = () => { $("toast").hidden = true; onBtn?.(); };
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($("toast").hidden = true), 4000);
}

// Lets the app open offline and be installed on the home screen.
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).then((reg) => {
    // Check for a newer version whenever the app comes back to the screen.
    document.addEventListener("visibilitychange", () => { if (!document.hidden) reg.update(); });
  });
  // When a new version takes over, reload once so you see it.
  let reloaded = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!reloaded && navigator.serviceWorker.controller) { reloaded = true; location.reload(); }
  });
}
