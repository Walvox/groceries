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
  collection, doc, onSnapshot, addDoc, updateDoc, deleteDoc, serverTimestamp, increment,
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";
import { firebaseConfig } from "./config.js";

const fb = initializeApp(firebaseConfig);
const auth = getAuth(fb);
// Keeps a copy on the phone so the app works with bad signal in the store.
const db = initializeFirestore(fb, {
  localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
});

const $ = (id) => document.getElementById(id);
let items = [];   // all saved items
let recipes = [];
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
    items = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    renderList(); renderSaved(); renderSuggestions();
  }, onErr));
  unsubs.push(onSnapshot(collection(db, "recipes"), (snap) => {
    recipes = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    renderRecipes();
  }, onErr));
}

// ---------- Tabs ----------
const titles = { list: "Shopping list", saved: "Saved items", recipes: "Recipes" };
document.querySelectorAll("nav button").forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll("nav button").forEach((x) => x.classList.toggle("active", x === b));
    for (const t of ["list", "saved", "recipes"]) $("tab-" + t).hidden = t !== b.dataset.tab;
    $("title").textContent = titles[b.dataset.tab];
  };
});

// ---------- Item helpers ----------
const clean = (s) => s.trim().replace(/\s+/g, " ");
const key = (s) => clean(s).toLowerCase();
const findItem = (name) => items.find((i) => i.key === key(name));

// Put an item on the list (creating it in Saved if it's new).
async function addToList(name, qty = 1) {
  name = clean(name);
  if (!name) return;
  const existing = findItem(name);
  if (!existing) {
    await addDoc(collection(db, "items"), {
      name, key: key(name), qty, onList: true, addedAt: serverTimestamp(),
      lastBought: null, timesBought: 0,
    });
  } else if (existing.onList) {
    await updateDoc(doc(db, "items", existing.id), { qty: increment(qty) });
  } else {
    await updateDoc(doc(db, "items", existing.id), { onList: true, qty, addedAt: serverTimestamp() });
  }
}

$("add-form").onsubmit = (e) => {
  e.preventDefault();
  const v = $("add-input").value;
  $("add-input").value = "";
  addToList(v);
};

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

// ---------- Render: list ----------
function renderList() {
  const on = items.filter((i) => i.onList)
    .sort((a, b) => (a.addedAt?.seconds ?? 9e9) - (b.addedAt?.seconds ?? 9e9));
  const ul = $("list");
  ul.replaceChildren(...on.map((item) => {
    const li = el("li", "row");
    const check = el("button", "check"); check.setAttribute("aria-label", "Bought it");
    check.onclick = () => { li.classList.add("done"); setTimeout(() => boughtIt(item), 180); };
    const name = el("button", "name", item.name);
    name.onclick = () => editItemSheet(item);
    const minus = el("button", "qtybtn", "−"); minus.onclick = () => setQty(item, item.qty - 1);
    const qty = el("span", "qty", String(item.qty ?? 1));
    const plus = el("button", "qtybtn", "+"); plus.onclick = () => setQty(item, (item.qty ?? 1) + 1);
    li.append(check, name, minus, qty, plus);
    return li;
  }));
  $("list-empty").hidden = on.length > 0;
}

// ---------- Render: saved ----------
$("saved-search").oninput = () => renderSaved();
function renderSaved() {
  const q = key($("saved-search").value);
  const list = items.filter((i) => !q || i.key.includes(q))
    .sort((a, b) => a.key.localeCompare(b.key));
  $("saved").replaceChildren(...list.map((item) => {
    const li = el("li", "row" + (item.onList ? " onlist" : ""));
    const main = el("button", "name");
    main.append(el("span", "", item.name));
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
  $("saved-empty").hidden = items.length > 0;
}

function lastBoughtText(item) {
  if (!item.lastBought?.seconds) return "Never bought";
  const days = Math.floor((Date.now() / 1000 - item.lastBought.seconds) / 86400);
  if (days <= 0) return "Bought today";
  if (days === 1) return "Bought yesterday";
  return `Bought ${days} days ago`;
}

function renderSuggestions() {
  $("item-suggestions").replaceChildren(
    ...items.filter((i) => !i.onList).map((i) => { const o = el("option"); o.value = i.name; return o; }));
}

// ---------- Edit item sheet ----------
function editItemSheet(item) {
  const name = input(item.name);
  const qty = input(String(item.qty ?? 1), "number"); qty.min = 1; qty.inputMode = "numeric";
  const save = el("button", "primary wide", "Save");
  save.onclick = async () => {
    const n = clean(name.value);
    if (!n) return;
    const other = findItem(n);
    if (other && other.id !== item.id) { toast(`You already have "${other.name}"`); return; }
    await updateDoc(doc(db, "items", item.id), { name: n, key: key(n), qty: Math.max(1, parseInt(qty.value) || 1) });
    closeSheet();
  };
  const parts = [el("h2", "", "Edit item"), label("Name", name), label("How many", qty), save];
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
function renderRecipes() {
  const list = [...recipes].sort((a, b) => a.name.localeCompare(b.name));
  $("recipes").replaceChildren(...list.map((r) => {
    const li = el("li", "row");
    const b = el("button", "name");
    b.append(el("span", "", r.name));
    b.append(el("small", "muted", `${(r.ingredients || []).length} ingredients`));
    b.onclick = () => viewRecipe(r);
    li.append(b);
    return li;
  }));
  $("recipes-empty").hidden = list.length > 0;
}
$("new-recipe-btn").onclick = () => editRecipe(null);

function viewRecipe(r) {
  const checks = [];
  const ul = el("ul", "ingredients");
  for (const ing of r.ingredients || []) {
    const li = el("li");
    const lab = el("label");
    const cb = input("", "checkbox"); cb.checked = true;
    checks.push([cb, ing]);
    lab.append(cb, el("span", "", ing.name));
    if (ing.note) lab.append(el("small", "muted", " " + ing.note));
    li.append(lab); ul.append(li);
  }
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
  const steps = el("div", "steps", r.steps || "");
  const edit = el("button", "wide", "Edit recipe");
  edit.onclick = () => editRecipe(r);
  openSheet([
    el("h2", "", r.name),
    el("p", "muted small", "Untick anything you already have."),
    ul, add,
    ...(r.steps ? [el("h3", "", "Steps"), steps] : []),
    edit,
  ]);
}

function editRecipe(r) {
  const name = input(r?.name || "");
  const ings = el("textarea"); ings.rows = 8;
  ings.value = (r?.ingredients || []).map((i) => (i.note ? `${i.name} - ${i.note}` : i.name)).join("\n");
  ings.placeholder = "One per line, e.g.\nChicken breast - 2 lbs\nRice\nOnion - 1 large";
  const steps = el("textarea"); steps.rows = 8; steps.value = r?.steps || "";
  steps.placeholder = "How to make it (optional)";
  const save = el("button", "primary wide", "Save recipe");
  save.onclick = async () => {
    const data = {
      name: clean(name.value) || "Untitled recipe",
      ingredients: ings.value.split("\n").map(parseIngredient).filter(Boolean),
      steps: steps.value.trim(),
    };
    if (r) await updateDoc(doc(db, "recipes", r.id), data);
    else await addDoc(collection(db, "recipes"), { ...data, createdAt: serverTimestamp() });
    closeSheet();
  };
  const parts = [
    el("h2", "", r ? "Edit recipe" : "New recipe"),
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

// ---------- Menu ----------
$("menu-btn").onclick = () => {
  const out = el("button", "wide", "Sign out");
  out.onclick = () => { closeSheet(); signOut(auth); };
  openSheet([
    el("h2", "", "Menu"),
    el("p", "muted small", "Signed in as " + (auth.currentUser?.email || "")),
    out,
  ]);
};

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
  s.replaceChildren(close, ...children);
  s.hidden = false; $("sheet-backdrop").hidden = false;
}
function closeSheet() { $("sheet").hidden = true; $("sheet-backdrop").hidden = true; }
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
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js");
