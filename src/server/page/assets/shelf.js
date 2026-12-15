// Tabor shelf page (spec part 7): plain JS, no build. Without it the page works through its links and forms; with it,
// keep, toss, use and add-to-board show at once and roll back if the shelf says no (data-action, data-action-state),
// a keep or toss is undoable for 5 s, cards drag onto a board (or onto an agent, to hand it on), swipe on a phone, an
// item opens beside the wall without losing your place (on a phone, a sheet that holds focus until it closes), pictures
// and videos say when they're loading or couldn't load, a card's video plays from its chip, and the keyboard works.
// Messages are his words; the shelf's own reason for a refusal goes to the console, never the toast.
"use strict";
(function () {
  var baseMeta = document.querySelector('meta[name="base"]');
  var base = baseMeta ? baseMeta.getAttribute("content") || "" : ""; // "/shelf", or "" at the root

  // ------------------------------------------------------------ pictures and media: loading, ready, couldn't load
  function settle(el) {
    var pic = el.closest(".pic");
    if (!pic) return;
    var failed = el.tagName === "VIDEO" ? !!el.error : el.complete && el.naturalWidth === 0;
    var ready = el.tagName === "VIDEO" ? (el.readyState >= 2 || el.poster || el.preload === "none") : el.complete && el.naturalWidth > 0;
    if (failed) {
      pic.setAttribute("data-state", "error");
      var msg = pic.querySelector(".pic-msg");
      if (msg) {
        msg.textContent = el.tagName === "VIDEO" ? "Couldn't load the video." : "Couldn't load the picture.";
        msg.removeAttribute("aria-hidden");
      }
    } else if (ready) pic.setAttribute("data-state", "ready");
  }
  // The loading line shows only once the script is here to take it away (no script: the picture just loads).
  function watchMedia(root) {
    Array.prototype.slice.call(root.querySelectorAll(".pic img, .pic video")).forEach(function (el) {
      var pic = el.closest(".pic");
      if (pic && !pic.hasAttribute("data-state")) pic.setAttribute("data-state", "loading");
      settle(el);
      if (el.tagName === "VIDEO") {
        el.addEventListener("error", function () { settle(el); });
        if (el.readyState >= 1) duration(el);
      }
    });
  }
  function mmss(t) { t = Math.max(0, Math.round(t || 0)); return Math.floor(t / 60) + ":" + String(t % 60).padStart(2, "0"); }
  /** A card's play chip says the video's length once it's known. */
  function duration(v) {
    var tm = v.closest(".pic") && v.closest(".pic").querySelector("[data-dur]");
    if (tm && isFinite(v.duration) && v.duration > 0) tm.textContent = mmss(v.duration);
  }
  document.addEventListener("load", function (ev) { if (ev.target.closest) settle(ev.target); }, true);
  document.addEventListener("loadeddata", function (ev) { if (ev.target.closest) settle(ev.target); }, true);
  document.addEventListener("loadedmetadata", function (ev) { if (ev.target.tagName === "VIDEO") duration(ev.target); }, true);
  document.addEventListener("error", function (ev) { if (ev.target.closest) settle(ev.target); }, true);
  watchMedia(document);

  // A card's video plays in place from its chip and pauses on a second tap; without the script the chip opens the item.
  var PLAY = '<svg width="10" height="12" viewBox="0 0 10 12" aria-hidden="true"><path d="M1 1l8 5-8 5z" fill="currentColor"/></svg>';
  var PAUSE = '<svg width="10" height="12" viewBox="0 0 10 12" aria-hidden="true"><rect x="1" y="1" width="3" height="10" fill="currentColor"/><rect x="6" y="1" width="3" height="10" fill="currentColor"/></svg>';
  function chipShows(chip, playing) {
    var label = chip.getAttribute("aria-label").replace(/^(Play|Pause) /, "");
    chip.setAttribute("aria-label", (playing ? "Pause " : "Play ") + label);
    chip.querySelector(".pp").innerHTML = playing ? PAUSE : PLAY;
    chip.closest(".pic").classList.toggle("playing", playing);
  }
  document.addEventListener("click", function (ev) {
    var chip = ev.target.closest && ev.target.closest("[data-play]");
    if (!chip) return;
    var v = chip.closest(".pic").querySelector("video");
    if (!v) return;
    ev.preventDefault();
    if (v.paused) {
      Array.prototype.slice.call(document.querySelectorAll(".card video")).forEach(function (o) { if (o !== v && !o.paused) o.pause(); });
      v.play().catch(function () { location.href = chip.href; });
    } else v.pause();
  }, true);
  document.addEventListener("play", function (ev) { var c = ev.target.closest && ev.target.closest(".pic") && ev.target.closest(".pic").querySelector("[data-play]"); if (c) chipShows(c, true); }, true);
  document.addEventListener("pause", function (ev) { var c = ev.target.closest && ev.target.closest(".pic") && ev.target.closest(".pic").querySelector("[data-play]"); if (c) chipShows(c, false); }, true);
  document.addEventListener("timeupdate", function (ev) {
    var v = ev.target, tm = v.closest && v.closest(".pic") && v.closest(".pic").querySelector("[data-dur]");
    if (tm && isFinite(v.duration)) tm.textContent = (v.paused ? "" : mmss(v.currentTime) + " / ") + mmss(v.duration);
  }, true);

  var csrfMeta = document.querySelector('meta[name="csrf"]');
  if (!csrfMeta) return;
  var csrf = csrfMeta.getAttribute("content");

  var copyConnect = document.getElementById("copy-connect");
  if (copyConnect) copyConnect.addEventListener("click", async function () {
    var status = document.getElementById("connect-status");
    copyConnect.disabled = true;
    copyConnect.setAttribute("aria-busy", "true");
    status.textContent = "Copying…";
    try {
      await navigator.clipboard.writeText(document.getElementById("connect-command").textContent);
      status.textContent = "Copied. Run the command, then ask your agent to save one thing.";
    } catch (_) { status.textContent = "Copy failed. Select the command above and copy it."; }
    finally { copyConnect.disabled = false; copyConnect.removeAttribute("aria-busy"); }
  });

  function post(path, body) {
    return fetch(base + path, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify(body),
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) throw Object.assign(new Error((data && data.error && data.error.message) || "status " + res.status), { code: data && data.error && data.error.code, status: res.status });
        return data;
      });
    });
  }

  // ------------------------------------------------------------ the toast
  var toast = document.getElementById("toast");
  var toastMsg = document.getElementById("toast-msg");
  var undoBtn = document.getElementById("undo");
  var toastTimer = null;
  var undoable = []; // {undo: fn, until}
  function say(msg, undo) {
    if (!toast) return;
    Array.prototype.slice.call(document.querySelectorAll('.said[role="status"]')).forEach(function (el) { el.removeAttribute("role"); });
    toast.setAttribute("role", "status");
    toastMsg.textContent = msg;
    undoBtn.hidden = !undo;
    toast.hidden = false;
    if (undo) undoable.push({ undo: undo.fn, until: Date.now() + undo.ms });
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toast.hidden = true; }, undo ? undo.ms : 4000);
  }
  function undo() {
    var h = undoable.pop();
    while (h && h.until < Date.now()) h = undoable.pop();
    if (!h) { say("Nothing to undo."); return; }
    h.undo();
  }
  if (undoBtn) undoBtn.addEventListener("click", undo);

  /** A refusal: his words on the page, the shelf's reason in the console. */
  function refused(msg, e) {
    if (window.console && e) console.warn("tabor shelf:", msg, e.message || e);
    say(msg);
  }

  // While the shelf answers, the scope is busy for assistive tech too; a refusal or an answer clears it.
  function pending(scope, on) {
    if (!scope) return;
    if (on) { scope.setAttribute("data-action-state", "pending"); scope.setAttribute("aria-busy", "true"); }
    else { scope.removeAttribute("data-action-state"); scope.removeAttribute("aria-busy"); }
  }
  function rolledBack(scope) { if (scope) { scope.setAttribute("data-action-state", "rolledBack"); scope.removeAttribute("aria-busy"); } }

  // ------------------------------------------------------------ counts in the rail
  function bump(state, by) {
    Array.prototype.slice.call(document.querySelectorAll('[data-count="' + state + '"]')).forEach(function (el) {
      el.textContent = String(Math.max(0, Number(el.textContent || 0) + by));
    });
  }

  // ------------------------------------------------------------ keep and toss
  var main = document.getElementById("main");
  var listState = main ? main.getAttribute("data-list-state") : null;
  function cards() { return Array.prototype.slice.call(document.querySelectorAll(".card:not([hidden])")); }
  function cardOf(id) { return document.querySelector('.card[data-id="' + id + '"]'); }

  /** One keep or toss: each item leaves the list it no longer belongs to, or changes in place; undo puts it back. */
  function review(ids, action, scopeHint) {
    var changes = ids.map(function (id) {
      var card = cardOf(id);
      var from = card ? card.getAttribute("data-state") : (scopeHint && scopeHint.getAttribute("data-state")) || "suggested";
      var leaves = !!card && (action === "toss" ? true : listState === "suggested" || listState === "tossed");
      return { id: id, card: card, from: from, html: card ? card.innerHTML : null, leaves: leaves };
    });
    var detailActs = document.querySelector("#side [data-action-scope] .acts");
    var detailHtml = detailActs ? detailActs.parentNode.innerHTML : null;
    var detailId = document.querySelector("#side") ? document.querySelector("#side").getAttribute("data-id") : null;
    var cur = document.querySelector(".card.cur");
    var after = cur && ids.indexOf(cur.getAttribute("data-id")) >= 0 ? nextCard(cur, ids) : null;
    // Where focus was, so a refusal can put it back on the same button once the card is rebuilt.
    var focused = document.activeElement;
    var focusAction = focused && focused.getAttribute ? focused.getAttribute("data-action") : null;
    var focusCard = focused && focused.closest ? focused.closest(".card, #side [data-action-scope]") : null;
    var focusId = focusCard ? (focusCard.getAttribute("data-id") || detailId) : null;
    function apply() {
      changes.forEach(function (ch) {
        var to = action === "keep" ? "kept" : "tossed";
        if (ch.from !== to) { bump(ch.from, -1); bump(to, 1); }
        if (!ch.card) return;
        pending(ch.card, true);
        if (ch.leaves) {
          ch.card.style.setProperty("--gone-x", action === "keep" ? "40px" : "-40px");
          ch.card.classList.add("gone");
          setTimeout(function () { if (ch.card.classList.contains("gone")) ch.card.hidden = true; }, 170);
        } else {
          ch.card.setAttribute("data-state", to);
          var acts = ch.card.querySelector(".acts");
          if (acts) acts.remove();
          var newMark = ch.card.querySelector(".crow .newn");
          if (newMark) newMark.remove();
          var crow = ch.card.querySelector(".crow");
          if (!crow) { crow = document.createElement("div"); crow.className = "crow"; ch.card.appendChild(crow); }
          var badge = crow.querySelector(".badge:not(.priv), .life");
          if (!badge) { badge = document.createElement("span"); crow.insertBefore(badge, crow.firstChild); }
          badge.className = "badge"; badge.textContent = action === "keep" ? "Kept" : "Tossed";
        }
      });
      if (detailActs && ids.indexOf(detailId) >= 0) detailActs.parentNode.innerHTML = '<p class="meta">' + (action === "keep" ? "Kept." : "Tossed.") + "</p>";
      if (after) setCur(after);
      refreshKeepAll();
    }
    function restore(scopeState) {
      changes.forEach(function (ch) {
        var to = action === "keep" ? "kept" : "tossed";
        if (ch.from !== to) { bump(ch.from, 1); bump(to, -1); }
        if (!ch.card) return;
        ch.card.hidden = false;
        ch.card.classList.remove("gone", "swipe-keep", "swipe-toss");
        ch.card.style.transform = "";
        ch.card.innerHTML = ch.html;
        ch.card.setAttribute("data-state", ch.from);
        if (scopeState) ch.card.setAttribute("data-action-state", scopeState); else ch.card.removeAttribute("data-action-state");
        ch.card.removeAttribute("aria-busy");
        watchMedia(ch.card);
      });
      var scope = document.querySelector("#side [data-action-scope]");
      if (detailHtml !== null && scope && ids.indexOf(detailId) >= 0) scope.innerHTML = detailHtml;
      if (scopeHint) {
        if (scopeState) scopeHint.setAttribute("data-action-state", scopeState); else scopeHint.removeAttribute("data-action-state");
        scopeHint.removeAttribute("aria-busy");
      }
      refreshKeepAll();
      // Focus was on a button the rebuild replaced: put it back on the same action, or on the card's title.
      if (focusId && (!document.activeElement || document.activeElement === document.body)) {
        var home = focusCard && focusCard.matches(".card") ? cardOf(focusId) : document.querySelector("#side [data-action-scope]");
        var target = home && ((focusAction && home.querySelector('[data-action="' + focusAction + '"]')) || home.querySelector(".ct"));
        if (target) target.focus({ preventScroll: true });
      }
    }
    apply();
    if (scopeHint) pending(scopeHint, true);
    var n = ids.length === 1 ? "1" : String(ids.length);
    var restoring = changes[0] && changes[0].from === "tossed";
    var label = (action === "keep" ? (restoring ? "Restored" : "Kept") : "Tossed") + (ids.length === 1 ? "." : " " + n + ".");
    post("/review", { ids: ids, action: action }).then(function (r) {
      changes.forEach(function (ch) { if (ch.card) pending(ch.card, false); });
      if (scopeHint) pending(scopeHint, false);
      say(label, { ms: r.undoMs || 5000, fn: function () {
        restore("");
        post("/review/undo", { token: r.token }).then(function () { say("Undone."); }, function (e) {
          apply();
          refused("Too late to undo: it's already done.", e);
        });
      } });
    }).catch(function (e) {
      restore("rolledBack");
      var it = ids.length === 1 ? "it" : "them";
      refused((action === "toss" ? "Couldn't toss " + it : restoring ? "Couldn't restore " + it : "Couldn't keep " + it) + ". Try again.", e);
    });
  }

  /** Keep all keeps only the new items still on screen. */
  function refreshKeepAll() {
    var form = document.querySelector('.head form[data-review="keep"]');
    if (!form) return;
    var left = cards().filter(function (c) { return c.getAttribute("data-state") === "suggested" && !c.classList.contains("gone"); }).slice(0, 100);
    Array.prototype.slice.call(form.querySelectorAll('input[name="ids"]')).forEach(function (i) { i.remove(); });
    left.forEach(function (c) {
      var i = document.createElement("input");
      i.type = "hidden"; i.name = "ids"; i.value = c.getAttribute("data-id");
      form.appendChild(i);
    });
    var b = form.querySelector("button");
    if (b) b.textContent = "Keep all " + left.length;
    form.hidden = !left.length;
    var shown = document.querySelector("[data-shown]");
    if (shown && listState) {
      var nLeft = cards().filter(function (c) { return !c.classList.contains("gone"); }).length;
      shown.textContent = nLeft + (nLeft === 1 ? " item on screen" : " items on screen");
      var next = document.getElementById("next");
      if (next && !nLeft) next.hidden = false;
    }
  }

  // ------------------------------------------------------------ use: one-off or come back to, and the owner's mark
  function lifeAction(form) {
    var seg = form.closest("[data-action-scope]") || form.parentNode;
    var id = form.querySelector('input[name="id"]').value;
    var want = form.querySelector('input[name="life"]').value;
    var side = document.getElementById("side");
    var lifeSeg = side ? side.querySelector(".life-seg") : null;
    var buttons = lifeSeg ? Array.prototype.slice.call(lifeSeg.querySelectorAll("button")) : [];
    var unused = lifeSeg ? lifeSeg.querySelector(":scope > span") : null;
    var reason = side ? side.querySelector("[data-life-reason] .meta") : null;
    var clear = side ? side.querySelector("[data-clear]") : null;
    var card = cardOf(id);
    var before = {
      pressed: buttons.map(function (b) { return b.getAttribute("aria-pressed"); }),
      unused: unused ? unused.getAttribute("aria-current") : null,
      reason: reason ? reason.textContent : "",
      clear: clear ? clear.hidden : true,
      card: card && card.querySelector(".crow .life") ? card.querySelector(".crow .life").outerHTML : null,
      show: card ? card.getAttribute("data-show") : null,
    };
    var works = lifeSeg ? Number(lifeSeg.getAttribute("data-works") || 0) : 0;
    /** Shows a use (state, whether it's his mark, why) in the item and on its wall card, in one step. */
    function show(state, mine, why) {
      buttons.forEach(function (b) { b.setAttribute("aria-pressed", b.closest("form").querySelector('input[name="life"]').value === state ? "true" : "false"); });
      if (unused) { if (state === "unused") unused.setAttribute("aria-current", "true"); else unused.removeAttribute("aria-current"); }
      if (reason) reason.textContent = why;
      if (clear) clear.hidden = !mine;
      var cardLife = card ? card.querySelector(".crow .life") : null;
      var tpl = document.getElementById("life-labels");
      var label = tpl ? tpl.content.querySelector('[data-l="' + state + '"] .life') : null;
      if (cardLife && label) {
        var fresh = label.cloneNode(true);
        if (state === "resource" && works) fresh.appendChild(document.createTextNode(" · " + works + "×"));
        cardLife.replaceWith(fresh);
      }
      if (card) card.setAttribute("data-show", state === "resource" ? "again" : state === "one-off" ? "done" : "unused");
    }
    // Clearing his mark goes back to what its uses say, which the page already knows (data-derived).
    if (want === "derived") show(lifeSeg ? lifeSeg.getAttribute("data-derived") : "unused", false, lifeSeg ? lifeSeg.getAttribute("data-derived-reason") : "");
    else show(want, true, "You set this today");
    pending(seg, true);
    post("/life", { id: id, life: want }).then(function (r) {
      pending(seg, false);
      var l = r.life;
      works = l.works || 0;
      show(l.state, !!l.override, l.override ? "You set this today" : l.works ? "From its uses: " + l.works + (l.works === 1 ? " piece" : " pieces") + " of work" : "No work has used it yet");
      say(l.state === "resource" ? "Marked: come back to it." : l.state === "one-off" ? "Marked: one-off, done." : "Back to what its uses say.");
    }).catch(function (e) {
      buttons.forEach(function (b, i) { b.setAttribute("aria-pressed", before.pressed[i]); });
      if (unused) { if (before.unused) unused.setAttribute("aria-current", before.unused); else unused.removeAttribute("aria-current"); }
      if (reason) reason.textContent = before.reason;
      if (clear) clear.hidden = before.clear;
      if (card && before.card && card.querySelector(".crow .life")) card.querySelector(".crow .life").outerHTML = before.card;
      if (card && before.show) card.setAttribute("data-show", before.show);
      rolledBack(seg);
      refused("Couldn't change how it's used. Try again.", e);
    });
  }

  // ------------------------------------------------------------ add to a board (a button in the item, or a drag)
  function railCount(board, by) {
    var row = document.querySelector('.rb[data-board="' + board + '"] .cnt .num');
    if (row) row.textContent = String(Math.max(0, Number(row.textContent || 0) + by));
  }
  function fileTo(id, board, name, scope, onBack) {
    pending(scope, true);
    railCount(board, 1);
    function back(state) { railCount(board, -1); if (onBack) onBack(); if (scope) scope.setAttribute("data-action-state", state); }
    post("/file", { id: id, board: board }).then(function (r) {
      if (r && r.skipped && r.skipped.length && r.skipped[0].reason !== "already-filed") throw new Error("skipped: " + r.skipped[0].reason);
      pending(scope, false);
      say("Added to " + name, { ms: 5000, fn: function () {
        back("");
        post("/unfile", { id: id, board: board }).then(function () { say("Taken off " + name + "."); }, function (e) {
          railCount(board, 1);
          refused("Couldn't take it off " + name + ". Try again.", e);
        });
      } });
    }).catch(function (e) {
      back("rolledBack");
      refused("Couldn't add it to " + name + ". Try again.", e);
    });
  }
  function fileForm(form) {
    var id = form.querySelector('input[name="id"]').value;
    var board = form.querySelector('input[name="board"]').value;
    var btn = form.querySelector("button");
    var name = btn.getAttribute("data-board-name") || btn.textContent;
    var scope = form.closest("[data-action-scope]");
    var row = scope ? scope.querySelector("[data-boards]") : null;
    var rowBefore = row ? row.innerHTML : null;
    var chip = document.createElement("a");
    chip.className = "chip"; chip.href = base + "/?board=" + encodeURIComponent(board); chip.textContent = name;
    if (row) {
      var none = row.querySelector(".meta");
      if (none) none.remove();
      row.appendChild(chip);
    }
    form.hidden = true;
    fileTo(id, board, name, scope, function () {
      if (row && rowBefore !== null) row.innerHTML = rowBefore;
      form.hidden = false;
    });
  }

  // ------------------------------------------------------------ private
  function visForm(f) {
    var input = f.querySelector('input[name="visibility"]');
    var btn = f.querySelector("button");
    var want = input.value;
    var id = f.querySelector('input[name="id"]').value;
    function show(priv) {
      btn.setAttribute("aria-pressed", priv ? "true" : "false");
      btn.querySelector("b").textContent = priv ? "on" : "off";
      input.value = priv ? "shared" : "private";
      var card = cardOf(id);
      var crow = card ? card.querySelector(".crow") : null;
      var badge = crow ? crow.querySelector(".priv") : null;
      if (priv && crow && !badge) { var s = document.createElement("span"); s.className = "badge priv"; s.textContent = "Private"; crow.appendChild(s); }
      else if (!priv && badge) badge.remove();
    }
    show(want === "private");
    pending(f, true);
    post("/visibility", { id: id, visibility: want }).then(function (r) {
      pending(f, false);
      show(r.visibility === "private");
      say(r.visibility === "private" ? "Private: only you see it." : "Shared with your agents.");
    }).catch(function (e) {
      show(want !== "private");
      rolledBack(f);
      refused(want === "private" ? "Couldn't make it private. Try again." : "Couldn't share it again. Try again.", e);
    });
  }

  // ------------------------------------------------------------ handoffs (spec part 17): hand, take back, I've read it
  function waitingCount(handle, by) {
    var row = document.querySelector('.rb[data-agent="' + handle + '"] .cnt');
    if (!row) return;
    var b = row.querySelector(".newn");
    var n = Math.max(0, Number(b ? b.textContent : 0) + by);
    if (!b && n) { b = document.createElement("span"); b.className = "newn"; row.appendChild(b); }
    if (b) { if (n) b.textContent = String(n); else b.remove(); }
  }
  function nItems(n) { return n === 1 ? "1 item" : n + " items"; }
  /** A handoff's refusal in his words: a fixed line (one picked up already says so), the shelf's reason in the console. */
  function handRefused(msg, e) {
    refused(e && e.code === "conflict" ? "They've already picked it up, so it stays with them." : msg, e);
  }
  /** Hands ids to handle: shown at once by the caller (show), put back on a refusal or an undo (unshow). The undo takes
   *  back only the handoffs this hand added (unshow gets their ids), never an older one of the same item. */
  function hand(ids, handle, note, scope, show, unshow) {
    show();
    pending(scope, true);
    waitingCount(handle, ids.length);
    var body = { ids: ids, handle: handle };
    if (note) body.note = note;
    post("/hand", body).then(function (r) {
      pending(scope, false);
      var made = (r.handed || []).filter(function (h) { return h.added; });
      var added = made.map(function (h) { return h.id; });
      var ats = made.map(function (h) { return h.at || ""; });
      if (added.length < ids.length) waitingCount(handle, added.length - ids.length);
      say((added.length ? "Handed " + nItems(added.length) : "Already handed") + " to " + handle, added.length ? { ms: r.undoMs || 5000, fn: function () {
        unshow("", added);
        waitingCount(handle, -added.length);
        post("/hand/back", { ids: added, handle: handle, at: ats }).then(function () { say("Taken back."); }, function (e) {
          show();
          waitingCount(handle, added.length);
          handRefused("Couldn't take it back. Try again.", e);
        });
      } } : null);
    }).catch(function (e) {
      waitingCount(handle, -ids.length);
      unshow("rolledBack", ids);
      handRefused("Couldn't hand it on. Try again.", e);
    });
  }
  function handed(t) { return (t.getAttribute("data-handed") || "").split(" ").filter(Boolean); }
  /** Marks the tiles already handed to the picked agent: they can't be picked again, since a hand would add nothing. */
  function markHanded(f) {
    var to = f.querySelector('input[name="handle"]:checked');
    Array.prototype.slice.call(f.querySelectorAll(".pick[data-handed]")).forEach(function (t) {
      var done = !!to && handed(t).indexOf(to.value) >= 0;
      var box = t.querySelector("input");
      t.classList.toggle("handed", done);
      box.disabled = done;
      if (done) box.checked = false;
    });
  }
  function setHanded(t, handle, on) {
    var list = handed(t).filter(function (h) { return h !== handle; });
    if (on) list.push(handle);
    t.setAttribute("data-handed", list.sort().join(" "));
    var line = t.querySelector(".ph");
    if (list.length && !line) { line = document.createElement("span"); line.className = "ph"; t.appendChild(line); }
    if (line) { if (list.length) line.textContent = "Handed to " + list.join(", "); else line.remove(); }
  }
  function handForm(f) {
    var to = f.querySelector('input[name="handle"]:checked');
    var picks = Array.prototype.slice.call(f.querySelectorAll('input[name="ids"]:checked'));
    // A form that can't go yet says why at once, in the form, and marks itself as sent nowhere.
    var err = f.querySelector(".hand-err");
    if (err) err.remove();
    if (!to || !picks.length) {
      err = document.createElement("p");
      err.className = "err hand-err"; err.setAttribute("role", "alert");
      err.textContent = !to ? "Pick who to hand it to." : "Pick something to hand on.";
      f.querySelector(".hand-go").before(err);
      rolledBack(f);
      return;
    }
    var note = f.querySelector('input[name="note"]');
    var tiles = picks.map(function (i) { return i.closest(".pick"); });
    var handle = to.value;
    hand(picks.map(function (i) { return i.value; }), handle, note ? note.value.trim() : "", f, function () {
      tiles.forEach(function (t) { setHanded(t, handle, true); });
      markHanded(f);
      handLabel(f);
    }, function (state, back) {
      // Only the tiles this hand added go back; one handed before stays marked.
      tiles.forEach(function (t) {
        var box = t.querySelector("input");
        if (back.indexOf(box.value) < 0) return;
        setHanded(t, handle, false);
        box.disabled = false;
        box.checked = true;
      });
      markHanded(f);
      handLabel(f);
      if (state) f.setAttribute("data-action-state", state);
    });
  }
  function handLabel(f) {
    var to = f.querySelector('input[name="handle"]:checked');
    var n = f.querySelectorAll('input[name="ids"]:checked').length;
    var b = f.querySelector('button[data-action="hand"]');
    if (b) b.textContent = "Hand " + (n > 1 ? n + " " : "") + (to ? "to " + to.value : "it");
  }
  document.addEventListener("change", function (ev) {
    var f = ev.target.closest && ev.target.closest("form[data-hand]");
    if (!f) return;
    var err = f.querySelector(".hand-err");
    if (err) { err.remove(); f.removeAttribute("data-action-state"); }
    if (ev.target.name === "handle") markHanded(f);
    handLabel(f);
  });
  function handOne(f) {
    var btn = f.querySelector("button");
    var label = btn.querySelector("span:last-child");
    var handle = f.querySelector('input[name="handle"]').value;
    var before = label.textContent;
    hand([f.querySelector('input[name="ids"]').value], handle, "", f, function () {
      btn.setAttribute("aria-pressed", "true"); btn.disabled = true; label.textContent = "Handed to " + handle;
    }, function (state) {
      btn.setAttribute("aria-pressed", "false"); btn.disabled = false; label.textContent = before;
      if (state) f.setAttribute("data-action-state", state);
    });
  }
  function takeBack(f) {
    var row = f.closest("[data-stage]");
    var id = f.querySelector('input[name="ids"]').value;
    var handle = f.querySelector('input[name="handle"]').value;
    // Its undo hands it on again with the words it went with.
    var noteIn = f.querySelector('input[name="note"]');
    var note = noteIn ? noteIn.value : "";
    function hide() { if (row) { row.classList.add("gone"); setTimeout(function () { if (row.classList.contains("gone")) row.hidden = true; }, 170); } }
    function unhide(state) { if (row) { row.hidden = false; row.classList.remove("gone"); if (state) row.setAttribute("data-action-state", state); } }
    hide();
    waitingCount(handle, -1);
    pending(row, true);
    var atIn = f.querySelector('input[name="at"]');
    var body0 = { ids: [id], handle: handle };
    if (atIn && atIn.value) body0.at = [atIn.value];
    post("/hand/back", body0).then(function (r) {
      pending(row, false);
      var t = (r.takenBack || [])[0] || {};
      if (!t.removed) { unhide(""); waitingCount(handle, 1); say("Couldn't find that handoff."); return; }
      var body = { ids: [id], handle: handle };
      if (note) body.note = note;
      say(t.told ? "Taken back from " + handle + ", but they had already been told about it" : "Taken back from " + handle, { ms: 5000, fn: function () {
        unhide("");
        waitingCount(handle, 1);
        post("/hand", body).then(function () { say("Handed to " + handle + " again."); }, function (e) {
          hide(); waitingCount(handle, -1); handRefused("Couldn't hand it again. Try again.", e);
        });
      } });
    }).catch(function (e) {
      unhide("rolledBack");
      waitingCount(handle, 1);
      handRefused("Couldn't take it back. Try again.", e);
    });
  }
  function pickup(f) {
    var row = f.closest("[data-stage]");
    var id = f.querySelector('input[name="id"]').value;
    var step = row ? row.querySelector('[data-step="picked"]') : null;
    var passed = row ? row.querySelector('[data-step="passed"]') : null;
    var stepBefore = step ? step.innerHTML : null;
    function show() {
      if (row) row.setAttribute("data-stage", "picked");
      if (passed) passed.setAttribute("data-state", "done");
      if (step) { step.setAttribute("data-state", "now"); var t = step.querySelector(".t, time"); if (t) { var n = document.createElement("time"); n.textContent = "Now"; t.replaceWith(n); } }
      f.hidden = true;
    }
    function unshow(state) {
      if (row) { row.setAttribute("data-stage", "passed"); if (state) row.setAttribute("data-action-state", state); }
      if (passed) passed.setAttribute("data-state", "now");
      if (step && stepBefore !== null) { step.setAttribute("data-state", "todo"); step.innerHTML = stepBefore; }
      f.hidden = false;
    }
    show();
    pending(row, true);
    post("/pickup", { id: id }).then(function (r) {
      pending(row, false);
      // Undo only a pickup this press made: one already there (marked in another tab) isn't this page's to take back.
      if (!r.recorded) { say(r.pickedUp ? "Already marked as read." : "Couldn't find that handoff."); if (!r.pickedUp) unshow(""); return; }
      say("Marked as read", { ms: 5000, fn: function () {
        unshow("");
        post("/pickup/undo", { id: id, at: r.at }).then(function () { say("Undone."); }, function (e) { show(); handRefused("Couldn't undo. Try again.", e); });
      } });
    }).catch(function (e) {
      unshow("rolledBack");
      handRefused("Couldn't mark it. Try again.", e);
    });
  }

  // ------------------------------------------------------------ Wiki inline review (APP-232)
  var wikiInFlight = new Set();
  var wikiReviewBar = null;
  var wikiReviewBarAnchor = null;
  function wikiReview(f) {
    var action = f.querySelector('input[name="action"]') ? f.querySelector('input[name="action"]').value : "";
    var id = f.querySelector('input[name="id"]') ? f.querySelector('input[name="id"]').value : "";
    if (!action || !id || wikiInFlight.has(id)) return;
    wikiInFlight.add(id);
    var scopes = Array.prototype.slice.call(document.querySelectorAll('[data-review-scope="' + CSS.escape(id) + '"]'));
    var primary = f.closest("[data-action-scope]") || scopes[0] || null;
    if (primary && scopes.indexOf(primary) < 0) scopes.unshift(primary);
    var liveBar = document.querySelector(".wiki-review-bar");
    if (liveBar) {
      wikiReviewBar = liveBar;
      wikiReviewBarAnchor = { parent: liveBar.parentNode, next: liveBar.nextSibling };
    }
    var reviewBar = wikiReviewBar;
    var showMode = reviewBar ? reviewBar.getAttribute("data-show") || "all" : "all";
    var isTopic = action === "accept" || (action === "dismiss" && scopes.some(function (s) {
      return s.classList.contains("wiki-section-suggested") || !!s.querySelector('input[name="action"][value="accept"]');
    }));
    var scopeSnaps = scopes.map(function (s) { return { el: s, html: s.innerHTML, cls: s.className, hidden: s.hidden }; });

    function updateCounts(delta) {
      var nextTotal = null;
      if (reviewBar) {
        var curT = Number(reviewBar.getAttribute("data-topics") || 0);
        var curL = Number(reviewBar.getAttribute("data-links") || 0);
        var t = Math.max(0, curT + (isTopic ? delta : 0));
        var l = Math.max(0, curL + (!isTopic ? delta : 0));
        nextTotal = t + l;
        reviewBar.setAttribute("data-topics", String(t));
        reviewBar.setAttribute("data-links", String(l));
        var parts = [];
        if (t > 0) parts.push(t + (t === 1 ? " suggested topic" : " suggested topics"));
        if (l > 0) parts.push(l + (l === 1 ? " suggested link" : " suggested links"));
        var summary = reviewBar.querySelector(".wiki-review-summary span");
        if (summary && parts.length) summary.textContent = parts.join(" and ") + " waiting for review.";
        if (nextTotal === 0) {
          reviewBar.remove();
        } else {
          if (!reviewBar.parentNode && wikiReviewBarAnchor && wikiReviewBarAnchor.parent) {
            wikiReviewBarAnchor.parent.insertBefore(reviewBar, wikiReviewBarAnchor.next && wikiReviewBarAnchor.next.parentNode === wikiReviewBarAnchor.parent ? wikiReviewBarAnchor.next : null);
          }
          reviewBar.hidden = false;
        }
      }
      var badges = Array.prototype.slice.call(document.querySelectorAll('[data-count="wiki-pending"]'));
      badges.forEach(function (b) {
        var curVal = Number(b.textContent || 0);
        var val = nextTotal !== null ? nextTotal : Math.max(0, curVal + delta);
        b.textContent = String(val);
        b.hidden = val === 0;
      });
      return nextTotal;
    }

    function restoreScope() {
      scopeSnaps.forEach(function (sn) {
        sn.el.innerHTML = sn.html;
        sn.el.className = sn.cls;
        sn.el.hidden = sn.hidden;
        sn.el.removeAttribute("aria-busy");
        sn.el.removeAttribute("data-action-state");
      });
      updateCounts(1);
    }

    var leaves = action === "dismiss" || showMode === "suggested";
    scopes.forEach(function (s) {
      pending(s, true);
      Array.prototype.slice.call(s.querySelectorAll("button")).forEach(function (b) { b.disabled = true; });
      if (leaves) {
        s.hidden = true;
      } else {
        s.classList.remove("wiki-section-suggested", "wiki-card-suggested", "is-suggested");
        Array.prototype.slice.call(s.querySelectorAll(".wiki-card-suggested")).forEach(function (c) { c.classList.remove("wiki-card-suggested"); });
        Array.prototype.slice.call(s.querySelectorAll(".wiki-badge-suggested")).forEach(function (b) { b.className = "wiki-badge"; b.textContent = "Approved"; });
        Array.prototype.slice.call(s.querySelectorAll(".wiki-review-acts, .wiki-review-form")).forEach(function (r) { r.hidden = true; });
      }
    });
    updateCounts(-1);
    var nextBtn = document.querySelector(".wiki-review-btn:not([disabled])");
    if (nextBtn && !nextBtn.closest("[hidden]")) nextBtn.focus({ preventScroll: true });
    else if (main) main.focus({ preventScroll: true });
    var expectedStatus = action === "dismiss" ? "Suggestion dismissed." : "Approved for your Wiki.";
    say(expectedStatus);

    post("/wiki/review", { action: action, id: id }).then(function (r) {
      wikiInFlight.delete(id);
      scopes.forEach(function (s) {
        pending(s, false);
        if (leaves) s.remove();
        else Array.prototype.slice.call(s.querySelectorAll(".wiki-review-acts, .wiki-review-form")).forEach(function (el) { el.remove(); });
      });
      Array.prototype.slice.call(document.querySelectorAll("template[data-wiki-ev]")).forEach(function (tpl) {
        if (!tpl.content) return;
        Array.prototype.slice.call(tpl.content.querySelectorAll('[data-review-scope="' + CSS.escape(id) + '"]')).forEach(function (s) {
          if (leaves) s.remove();
          else {
            s.classList.remove("is-suggested");
            Array.prototype.slice.call(s.querySelectorAll(".wiki-badge-suggested")).forEach(function (b) { b.className = "wiki-badge"; b.textContent = "Approved"; });
            Array.prototype.slice.call(s.querySelectorAll(".wiki-review-acts, .wiki-review-form")).forEach(function (el) { el.remove(); });
          }
        });
      });
      if (reviewBar && wikiInFlight.size === 0) {
        var left = Number(reviewBar.getAttribute("data-topics") || 0) + Number(reviewBar.getAttribute("data-links") || 0);
        if (left === 0) reviewBar.remove();
      }
      if (r && r.status && r.status !== expectedStatus) say(r.status);
    }).catch(function (e) {
      wikiInFlight.delete(id);
      if (e && (e.status === 409 || e.code === "conflict")) {
        say("That suggestion is no longer available.");
        location.reload();
        return;
      }
      restoreScope();
      if (primary) {
        rolledBack(primary);
        var btn = primary.querySelector('form[data-wiki-review="' + action + '"] button');
        if (btn) btn.focus({ preventScroll: true });
      }
      refused("Couldn't save that decision. Try again.", e);
    });
  }

  document.addEventListener("submit", function (ev) {
    var f = ev.target;
    if (f.matches("form[data-review]")) {
      ev.preventDefault();
      var ids = Array.prototype.slice.call(f.querySelectorAll('input[name="ids"]')).map(function (i) { return i.value; });
      if (ids.length) review(ids, f.getAttribute("data-review"), f.closest("[data-action-scope]"));
    } else if (f.matches("form.wiki-review-form")) { ev.preventDefault(); wikiReview(f); }
    else if (f.matches("form.wiki-search") && document.body.classList.contains("view-wiki")) {
      ev.preventDefault();
      var qs = new URLSearchParams(new FormData(f));
      var act = f.getAttribute("action") || (base + "/wiki");
      swapWiki(act + "?" + qs.toString(), true);
    }
    else if (f.matches("form[data-life]")) { ev.preventDefault(); lifeAction(f); }
    else if (f.matches("form[data-file]")) { ev.preventDefault(); fileForm(f); }
    else if (f.matches("form[data-vis]")) { ev.preventDefault(); visForm(f); }
    else if (f.matches("form[data-hand]")) { ev.preventDefault(); handForm(f); }
    else if (f.matches("form[data-hand-one]")) { ev.preventDefault(); handOne(f); }
    else if (f.matches("form[data-take-back]")) { ev.preventDefault(); takeBack(f); }
    else if (f.matches("form[data-pickup]")) { ev.preventDefault(); pickup(f); }
  });

  // ------------------------------------------------------------ mobile navigation drawer + item sheet
  var wide = window.matchMedia("(min-width: 1024px)");
  var menuToggle = document.getElementById("menu-toggle");
  var railNav = document.getElementById("workspace-rail");
  var closeMenuBtn = document.getElementById("close-menu");

  // Below 1024 px the item is a sheet over the page, or Menu opens the rail: keep background inert until closed.
  function syncModal() {
    var side = document.querySelector("aside.side.detail");
    var sheet = !!side && !wide.matches;
    var menuOpen = !!menuToggle && menuToggle.open && !wide.matches && !sheet;
    if (wide.matches && menuToggle && menuToggle.open) menuToggle.open = false;
    if (side) {
      if (sheet) { side.setAttribute("role", "dialog"); side.setAttribute("aria-modal", "true"); }
      else { side.removeAttribute("role"); side.removeAttribute("aria-modal"); }
    }
    Array.prototype.slice.call(document.querySelectorAll(".skip, .bar, .rail")).forEach(function (el) {
      if (sheet) el.setAttribute("inert", ""); else el.removeAttribute("inert");
    });
    Array.prototype.slice.call(document.querySelectorAll("main, .dock")).forEach(function (el) {
      if (sheet || menuOpen) el.setAttribute("inert", ""); else el.removeAttribute("inert");
    });
  }
  function closeDrawer(returnFocus) {
    if (!menuToggle || !menuToggle.open) return;
    menuToggle.open = false;
    syncModal();
    if (returnFocus) {
      var sum = menuToggle.querySelector("summary");
      if (sum) sum.focus({ preventScroll: true });
    }
  }
  if (menuToggle) {
    menuToggle.addEventListener("toggle", function () {
      syncModal();
      if (menuToggle.open && !wide.matches && railNav) {
        var first = railNav.querySelector("a, button");
        if (first) first.focus({ preventScroll: true });
      } else if (!menuToggle.open) {
        var active = document.activeElement;
        if (!active || active === document.body || (railNav && railNav.contains(active))) {
          var sum = menuToggle.querySelector("summary");
          if (sum) sum.focus({ preventScroll: true });
        }
      }
    });
  }
  if (closeMenuBtn) {
    closeMenuBtn.hidden = false;
    closeMenuBtn.addEventListener("click", function () { closeDrawer(true); });
  }
  if (railNav) {
    railNav.addEventListener("click", function (ev) {
      if (!wide.matches && ev.target.closest && ev.target.closest("a[href]")) closeDrawer(false);
    });
  }
  syncModal();
  if (wide.addEventListener) wide.addEventListener("change", syncModal);
  function swapSide(url, push) {
    var wasOpen = document.querySelector("aside.side.detail");
    var closedId = wasOpen ? wasOpen.getAttribute("data-id") : null;
    return fetch(url, { credentials: "same-origin", headers: { "X-Tabor-Panel": "1" } }).then(function (res) {
      if (!res.ok || res.redirected) throw new Error("load");
      return res.text();
    }).then(function (text) {
      var doc = new DOMParser().parseFromString(text, "text/html");
      var fresh = doc.querySelector("aside.side");
      var old = document.querySelector("aside.side");
      var layout = document.querySelector(".layout");
      if (old) old.remove();
      if (fresh) layout.appendChild(document.adoptNode(fresh));
      layout.className = doc.querySelector(".layout").className;
      document.body.className = doc.body.className;
      document.title = doc.title;
      if (push) history.pushState({ side: true }, "", url);
      Array.prototype.slice.call(document.querySelectorAll(".card.sel")).forEach(function (c) { c.classList.remove("sel"); });
      syncModal();
      var item = fresh && fresh.classList.contains("detail");
      if (item) {
        watchMedia(fresh);
        var id = fresh.getAttribute("data-id");
        var c = id ? cardOf(id) : null;
        if (c) setCur(c, true);
        var title = fresh.querySelector("#dt-title");
        if (title) { title.setAttribute("tabindex", "-1"); title.focus({ preventScroll: !wide.matches }); }
        // Opened by a click: its video starts (the click lets it play with sound).
        var v = push ? fresh.querySelector(".pic video") : null;
        if (v) v.play().catch(function () {});
      } else if (closedId) {
        // Closed: focus goes back to the card it was opened from, or to the page.
        var from = cardOf(closedId);
        var link = from ? from.querySelector("a.ct") : null;
        if (link) link.focus({ preventScroll: true }); else if (main) main.focus({ preventScroll: true });
      }
    }).catch(function () { location.href = url; });
  }
  // ------------------------------------------------------------ Fast Wiki navigation & 0ms Map/Time focus (APP-235)
  var wikiAbort = null;
  function isWikiUrl(u) {
    var wikiPath = (base || "") + "/wiki";
    var rootPath = (base || "") + "/";
    if (u.pathname === wikiPath) return true;
    if (u.pathname === rootPath) {
      var p = u.searchParams;
      return !p.has("view") && !p.has("board") && !p.has("item") && !p.has("project") && !p.has("agent") && !p.has("tab") && !p.has("q") && !p.has("state") && !p.has("saver") && !p.has("type") && !p.has("source") && !p.has("kind");
    }
    return false;
  }
  function applyWikiFocus(chart, sourceId, href, push) {
    var tpl = chart.querySelector('template[data-wiki-ev="' + CSS.escape(sourceId) + '"]');
    var evEl = chart.querySelector("#wiki-evidence");
    if (!tpl || !evEl || !tpl.content) return false;
    var fresh = tpl.content.firstElementChild ? tpl.content.firstElementChild.cloneNode(true) : null;
    if (!fresh) return false;
    evEl.replaceWith(fresh);
    chart.setAttribute("data-selected-id", sourceId);
    var idx = tpl.getAttribute("data-wiki-idx");
    Array.prototype.slice.call(chart.querySelectorAll(".wiki-node, .wiki-tmark")).forEach(function (n) {
      var on = n.getAttribute("data-source-id") === sourceId;
      n.classList.toggle("is-selected", on);
      if (on) n.setAttribute("aria-current", "true"); else n.removeAttribute("aria-current");
      var dot = n.querySelector(".wiki-node-dot");
      if (dot) dot.setAttribute("r", on ? "9" : "6.5");
      var br = n.querySelector(".wiki-bridge-ring");
      if (br) br.setAttribute("r", on ? "12.5" : "10");
    });
    var edges = Array.prototype.slice.call(chart.querySelectorAll(".wiki-edge"));
    edges.forEach(function (e) {
      var on = e.getAttribute("data-source-id") === sourceId;
      e.classList.toggle("is-active", on);
      e.classList.toggle("is-dim", !on && edges.length > 1);
    });
    Array.prototype.slice.call(document.querySelectorAll('.wiki article[id^="source-"]')).forEach(function (art) {
      art.classList.toggle("is-focused", idx !== null && art.id === "source-" + idx);
    });
    Array.prototype.slice.call(document.querySelectorAll(".wiki-views a")).forEach(function (a) {
      var raw = a.getAttribute("href");
      if (!raw) return;
      var lu = new URL(raw, location.href);
      if (lu.searchParams.get("view") === "map" || lu.searchParams.get("view") === "time") {
        lu.searchParams.set("focus", sourceId);
        a.setAttribute("href", lu.pathname + lu.search);
      }
    });
    if (href && push) {
      var nextU = new URL(href, location.href);
      history.replaceState({ wiki: true, focus: sourceId }, "", nextU.pathname + nextU.search + nextU.hash);
    }
    return true;
  }
  function swapWiki(url, push) {
    if (!main) { location.href = url; return; }
    if (wikiAbort) wikiAbort.abort();
    wikiAbort = typeof AbortController === "function" ? new AbortController() : null;
    main.setAttribute("aria-busy", "true");
    return fetch(url, {
      credentials: "same-origin",
      headers: { "X-Tabor-Wiki": "1", Accept: "application/json" },
      signal: wikiAbort ? wikiAbort.signal : undefined,
    }).then(function (res) {
      if (!res.ok || res.redirected) throw new Error("load");
      var ct = res.headers.get("content-type") || "";
      if (ct.indexOf("application/json") < 0) throw new Error("html");
      return res.json();
    }).then(function (d) {
      main.removeAttribute("aria-busy");
      main.innerHTML = d.wiki;
      var layout = document.querySelector(".layout");
      var oldSide = document.querySelector("aside.side");
      if (oldSide) oldSide.remove();
      if (d.side && layout) {
        var wrap = document.createElement("div");
        wrap.innerHTML = d.side;
        if (wrap.firstElementChild) layout.appendChild(wrap.firstElementChild);
      }
      if (layout) layout.className = "layout" + (d.layoutCls || "");
      if (d.bodyClass) document.body.className = d.bodyClass;
      if (d.title) document.title = d.title;
      wikiReviewBar = document.querySelector(".wiki-review-bar");
      wikiReviewBarAnchor = wikiReviewBar ? { parent: wikiReviewBar.parentNode, next: wikiReviewBar.nextSibling } : null;
      if (typeof d.wikiPendingCount === "number") {
        Array.prototype.slice.call(document.querySelectorAll('[data-count="wiki-pending"]')).forEach(function (b) {
          b.textContent = String(d.wikiPendingCount);
          b.hidden = d.wikiPendingCount === 0;
        });
      }
      var isPending = d.show === "suggested";
      var pendingLink = document.querySelector('#workspace-rail a[href$="/wiki?show=suggested"]');
      if (pendingLink) {
        if (isPending) pendingLink.setAttribute("aria-current", "page");
        else pendingLink.removeAttribute("aria-current");
      }
      if (push) history.pushState({ wiki: true }, "", url);
      closeDrawer(false);
      syncModal();
    }).catch(function (err) {
      if (err && err.name === "AbortError") return;
      main.removeAttribute("aria-busy");
      location.href = url;
    });
  }

  document.addEventListener("click", function (ev) {
    if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
    var a = ev.target.closest("a[href]");
    if (a && a.hasAttribute("data-play")) return;
    if (!a) return;
    var tgt = a.getAttribute("target");
    if (tgt) return;
    var rawHref = a.getAttribute("href");
    if (!rawHref || rawHref.charAt(0) === "#") return;
    var u = new URL(rawHref, location.href);
    if (u.origin !== location.origin) return;
    // 0ms client-side Map/Time evidence swap when clicking a source node/mark/focus link on this page.
    var chart = a.closest ? a.closest(".wiki-chart") : null;
    if (chart) {
      var sourceId = a.getAttribute("data-source-id") || a.getAttribute("data-focus-id");
      if (sourceId && applyWikiFocus(chart, sourceId, rawHref, true)) {
        ev.preventDefault();
        return;
      }
    }
    // Fast partial Wiki navigation when already in the Wiki workspace.
    if (document.body.classList.contains("view-wiki") && isWikiUrl(u)) {
      ev.preventDefault();
      swapWiki(u.pathname + u.search, true);
      return;
    }
    var here = new URL(location.href);
    var opening = u.searchParams.has("item") && sameView(u, here);
    var closing = (a.id === "close-item" || a.classList.contains("scrim")) && !u.searchParams.has("item");
    if (!opening && !closing) return;
    ev.preventDefault();
    swapSide(u.pathname + u.search, true);
  });
  function sameView(a, b) {
    var x = new URLSearchParams(a.search), y = new URLSearchParams(b.search);
    x.delete("item"); y.delete("item");
    x.sort(); y.sort();
    return a.pathname === b.pathname && x.toString() === y.toString();
  }
  window.addEventListener("popstate", function () {
    var u = new URL(location.href);
    if (document.body.classList.contains("view-wiki") && isWikiUrl(u)) {
      swapWiki(u.pathname + u.search, false);
      return;
    }
    swapSide(location.pathname + location.search, false);
  });

  // ------------------------------------------------------------ drag a card onto a board
  var dragId = null;
  function dragOn() { return wide.matches && window.matchMedia("(pointer: fine)").matches; }
  function setDraggable() { cards().forEach(function (c) { c.setAttribute("draggable", dragOn() ? "true" : "false"); }); }
  setDraggable();
  if (wide.addEventListener) wide.addEventListener("change", setDraggable);
  document.addEventListener("dragstart", function (ev) {
    var c = ev.target.closest && ev.target.closest(".card");
    if (!c || !dragOn()) return;
    dragId = c.getAttribute("data-id");
    c.classList.add("dragging");
    ev.dataTransfer.effectAllowed = "copy";
    ev.dataTransfer.setData("text/plain", dragId);
    Array.prototype.slice.call(document.querySelectorAll(".rb[data-board], .stack[data-board]")).forEach(function (t) { t.classList.add("drop"); });
    // An agent takes only what it can read: a private or tossed card is not offered to them.
    if (c.getAttribute("data-handable") === "true") Array.prototype.slice.call(document.querySelectorAll(".rb[data-agent]:not([data-janitor])")).forEach(function (t) { t.classList.add("drop"); });
  });
  document.addEventListener("dragend", function () {
    dragId = null;
    Array.prototype.slice.call(document.querySelectorAll(".dragging, .drop, .dropping")).forEach(function (t) { t.classList.remove("dragging", "drop", "dropping"); });
  });
  document.addEventListener("dragover", function (ev) {
    var t = dragId && ev.target.closest && ev.target.closest("[data-board].drop, [data-agent].drop");
    if (!t) return;
    ev.preventDefault();
    t.classList.add("dropping");
  });
  document.addEventListener("dragleave", function (ev) {
    var t = ev.target.closest && ev.target.closest("[data-board], .rb[data-agent]");
    if (t && !t.contains(ev.relatedTarget)) t.classList.remove("dropping");
  });
  document.addEventListener("drop", function (ev) {
    var a = dragId && ev.target.closest && ev.target.closest(".rb[data-agent].drop");
    if (a) {
      ev.preventDefault();
      var c = cardOf(dragId);
      hand([dragId], a.getAttribute("data-agent"), "", c, function () {}, function (state) { if (c && state) c.setAttribute("data-action-state", state); });
      return;
    }
    var t = dragId && ev.target.closest && ev.target.closest("[data-board].drop");
    if (!t) return;
    ev.preventDefault();
    var name = (t.querySelector(".name, .sname .h") || t).textContent.trim();
    fileTo(dragId, t.getAttribute("data-board"), name, cardOf(dragId), null);
  });

  // ------------------------------------------------------------ keys
  function setCur(c, quiet) {
    var old = document.querySelector(".card.cur");
    if (old) old.classList.remove("cur");
    if (!c) return;
    c.classList.add("cur");
    if (!quiet) c.scrollIntoView({ block: "nearest" });
  }
  function nextCard(c, skip) {
    var all = cards();
    var i = all.indexOf(c);
    var ok = function (x) { return skip.indexOf(x.getAttribute("data-id")) < 0; };
    for (var j = i + 1; j < all.length; j++) if (ok(all[j])) return all[j];
    for (var k = i - 1; k >= 0; k--) if (ok(all[k])) return all[k];
    return null;
  }
  function move(by) {
    var all = cards();
    if (!all.length) return;
    var cur = document.querySelector(".card.cur");
    var i = cur ? all.indexOf(cur) : -1;
    setCur(all[Math.max(0, Math.min(all.length - 1, i + by))]);
  }
  function act(c, action) {
    var f = c && c.querySelector('form[data-review="' + action + '"]');
    if (f) review([c.getAttribute("data-id")], action, c);
  }
  document.addEventListener("keydown", function (ev) {
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    var t = ev.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "SELECT" || t.tagName === "TEXTAREA")) {
      if (ev.key === "Escape") t.blur();
      return;
    }
    var cur = document.querySelector(".card.cur");
    switch (ev.key) {
      case "j": case "ArrowDown": move(1); break;
      case "k": case "ArrowUp": move(-1); break;
      case "a": if (cur) act(cur, "keep"); else move(1); break;
      case "x": if (cur) act(cur, "toss"); else move(1); break;
      case "A": var all = document.querySelector('.head form[data-review="keep"]'); if (all && !all.hidden) all.requestSubmit(); break;
      case "u": undo(); break;
      case "o": case "Enter": if (cur && t === document.body) { cur.querySelector("a.ct").click(); } else return; break;
      case "Escape":
        if (menuToggle && menuToggle.open && !wide.matches) { closeDrawer(true); break; }
        var close = document.getElementById("close-item");
        if (close) close.click(); else return;
        break;
      case "/": var q = document.getElementById("q"); if (q) q.focus(); break;
      default: return;
    }
    ev.preventDefault();
  });

  // ------------------------------------------------------------ swipe (touch): right keeps, left tosses
  var sw = null;
  document.addEventListener("pointerdown", function (ev) {
    if (ev.pointerType !== "touch") return;
    var c = ev.target.closest(".card");
    if (!c || !c.querySelector("form[data-review]") || ev.target.closest("button, input, select, video")) return;
    sw = { card: c, x: ev.clientX, y: ev.clientY, dx: 0, locked: null };
  });
  document.addEventListener("pointermove", function (ev) {
    if (!sw) return;
    var dx = ev.clientX - sw.x, dy = ev.clientY - sw.y;
    if (sw.locked === null && (Math.abs(dx) > 10 || Math.abs(dy) > 10)) sw.locked = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
    if (sw.locked !== "x") return;
    sw.dx = dx;
    sw.card.style.transform = "translateX(" + dx + "px)";
    sw.card.classList.toggle("swipe-keep", dx > 80 && !!sw.card.querySelector('form[data-review="keep"]'));
    sw.card.classList.toggle("swipe-toss", dx < -80 && !!sw.card.querySelector('form[data-review="toss"]'));
  });
  function swipeEnd() {
    if (!sw) return;
    var s = sw; sw = null;
    s.card.classList.remove("swipe-keep", "swipe-toss");
    s.card.style.transform = "";
    if (s.locked === "x" && s.dx > 80) act(s.card, "keep");
    else if (s.locked === "x" && s.dx < -80) act(s.card, "toss");
  }
  document.addEventListener("pointerup", swipeEnd);
  document.addEventListener("pointercancel", swipeEnd);
  // A swipe that locked sideways is not also a tap on the card's link.
  document.addEventListener("click", function (ev) {
    var c = ev.target.closest && ev.target.closest(".card");
    if (c && !ev.target.closest("a, button, input, video")) setCur(c);
  });
})();

document.getElementById("copy-public-link")?.addEventListener("click", async function () {
  const link = document.getElementById("public-link");
  link.select();
  try {
    await navigator.clipboard.writeText(link.value);
    this.textContent = "Copied";
  } catch {
    this.textContent = "Select and copy the link";
  }
});
