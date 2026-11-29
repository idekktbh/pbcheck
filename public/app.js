(function () {
  "use strict";

  /* ---------- helpers ---------- */
  var $ = function (id) { return document.getElementById(id); };
  /** Token names and symbols come from the open internet. Escape everything that goes into HTML. */
  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; });
  }
  function clamp(x, a, b) { return Math.max(a, Math.min(b, x)); }
  function money(n) {
    if (n == null) return "N/A";
    if (n >= 1e9) return "$" + (n / 1e9).toFixed(2) + "B";
    if (n >= 1e6) return "$" + (n / 1e6).toFixed(2).replace(/\.?0+$/, "") + "M";
    if (n >= 1e3) return "$" + (n / 1e3).toFixed(1) + "K";
    return "$" + Math.round(n);
  }
  var BOLT = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M13.2 2 4.5 13.6h6.1L9.8 22l8.7-11.6h-6.1L13.2 2z"/></svg>';
  var ICON = {
    pass: '<svg class="ok" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-label="Pass"><circle cx="12" cy="12" r="9"/><path d="M8 12.3l2.7 2.7L16 9.6"/></svg>',
    warn: '<svg class="wa" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-label="Caution"><path d="M12 4l9 16H3L12 4z"/><path d="M12 10v4.2M12 17.2v.1"/></svg>',
    fail: '<svg class="fa" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-label="Fail"><circle cx="12" cy="12" r="9"/><path d="M9 9l6 6M15 9l-6 6"/></svg>',
    na: '<svg class="na" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-label="Not available"><circle cx="12" cy="12" r="9"/><path d="M8.5 12h7"/></svg>'
  };
  var TONES = { good: 1, warn: 1, bad: 1, plain: 1 };
  var tone = function (t) { return TONES[t] ? t : "plain"; };

  function api(path, body) {
    var opts = { credentials: "same-origin", headers: {} };
    if (body !== undefined) { opts.method = "POST"; opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
    return fetch("/api/" + path, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) { return { ok: res.ok, status: res.status, data: data }; });
    }).catch(function () { return { ok: false, status: 0, data: { error: "Could not reach the server. Check your connection." } }; });
  }

  /* ---------- state ---------- */
  var state = { user: null, free: null, packs: [], freeUses: 5, chain: "sol", result: null, scanning: false };

  function loadMe() {
    return api("me").then(function (r) {
      if (r.ok) { state.user = r.data.user; state.free = r.data.free; }
      renderHeader(); renderStore();
      return r;
    });
  }

  /* ---------- toast + overlay ---------- */
  var toastTimer;
  function toast(msg) {
    var t = $("toast"); t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.hidden = true; }, 3200);
  }
  function openSheet(html) { $("sheet").innerHTML = html; $("overlay").hidden = false; var f = $("sheet").querySelector("input, .btn"); if (f) f.focus(); }
  function closeSheet() { $("overlay").hidden = true; }
  $("overlay").addEventListener("click", function (e) { if (e.target === $("overlay")) closeSheet(); });
  document.addEventListener("keydown", function (e) { if (e.key === "Escape" && !$("overlay").hidden) closeSheet(); });

  /* ---------- header ---------- */
  function renderHeader() {
    var u = state.user;
    $("hdrRight").innerHTML = u
      ? '<button class="usesbtn' + (u.uses === 0 ? " empty" : "") + '" id="usesBtn" type="button" aria-label="' + u.uses + (u.uses === 1 ? " use left" : " uses left") + '. Open store">' + BOLT + "<span>" + u.uses + '</span></button>' +
        '<button class="plusbtn" id="plusBtn" type="button" aria-label="Get more uses"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></button>'
      : '<button class="signin" id="signinBtn" type="button">Sign in</button>';
    if (u) { $("usesBtn").addEventListener("click", gotoUses); $("plusBtn").addEventListener("click", gotoUses); }
    else $("signinBtn").addEventListener("click", function () { openAuth("signin"); });
  }

  /* ---------- sign in / sign up sheet ---------- */
  var A = null;
  var resendTimer = null;

  function openAuth(mode, then) {
    A = { mode: mode, step: mode === "signin" ? "login" : "email", email: "", token: "", then: then || null, error: "", busy: false, wait: 0 };
    renderAuth();
  }
  function startResendTimer(sec) {
    clearInterval(resendTimer); A.wait = sec;
    resendTimer = setInterval(function () {
      if (!A) { clearInterval(resendTimer); return; }
      A.wait = Math.max(0, A.wait - 1);
      var b = $("resend"); if (b) { b.disabled = A.wait > 0; b.textContent = A.wait > 0 ? "Resend code in " + A.wait + "s" : "Resend code"; }
      if (A.wait === 0) clearInterval(resendTimer);
    }, 1000);
  }

  function renderAuth() {
    var s = A, h = "", err = s.error ? '<div class="err" role="alert">' + esc(s.error) + "</div>" : "";
    var email = esc(s.email);
    if (s.step === "login") {
      h = '<h2 id="sheetTitle">Sign in</h2><p>Welcome back.</p>' +
        '<form id="authForm" novalidate><input type="email" id="aEmail" autocomplete="email" placeholder="Email" aria-label="Email" value="' + email + '">' +
        '<input type="password" id="aPass" autocomplete="current-password" placeholder="Password" aria-label="Password">' + err +
        '<button class="btn" type="submit"' + (s.busy ? " disabled" : "") + ">Sign in</button></form>" +
        '<div class="links"><button class="linkbtn" type="button" data-go="reset">Forgot password?</button><button class="linkbtn" type="button" data-go="signup">Create account</button></div>';
    } else if (s.step === "email") {
      var reset = s.mode === "reset";
      h = '<h2 id="sheetTitle">' + (reset ? "Reset your password" : "Create your account") + "</h2><p>We will email you a 6-digit code.</p>" +
        '<form id="authForm" novalidate><input type="email" id="aEmail" autocomplete="email" placeholder="Email" aria-label="Email" value="' + email + '">' + err +
        '<button class="btn" type="submit"' + (s.busy ? " disabled" : "") + ">Send code</button></form>" +
        '<div class="links"><button class="linkbtn" type="button" data-go="signin">' + (reset ? "Back to sign in" : "I already have an account") + "</button></div>";
    } else if (s.step === "code") {
      h = '<h2 id="sheetTitle">Check your email</h2><p>Enter the 6-digit code sent to ' + email + ".</p>" +
        '<form id="authForm" novalidate><input type="text" class="code" id="aCode" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="······" aria-label="6-digit code">' + err +
        '<button class="btn" type="submit"' + (s.busy ? " disabled" : "") + ">Verify</button></form>" +
        '<div class="links"><button class="linkbtn" type="button" id="resend"' + (s.wait > 0 ? " disabled" : "") + ">" + (s.wait > 0 ? "Resend code in " + s.wait + "s" : "Resend code") + '</button><button class="linkbtn" type="button" data-go="email">Change email</button></div>';
    } else if (s.step === "password") {
      var rs = s.mode === "reset";
      h = '<h2 id="sheetTitle">' + (rs ? "Choose a new password" : "Choose a password") + "</h2><p>Your email is verified.</p>" +
        '<form id="authForm" novalidate><input type="password" id="aPass" autocomplete="new-password" placeholder="Password" aria-label="Password"><p class="hint">At least 8 characters.</p>' + err +
        '<button class="btn" type="submit"' + (s.busy ? " disabled" : "") + ">" + (rs ? "Save password" : "Create account") + "</button></form>";
    }
    openSheet(h);
    var form = $("authForm");
    if (form) form.addEventListener("submit", function (e) { e.preventDefault(); submitAuth(); });
    var code = $("aCode");
    if (code) code.addEventListener("input", function () { code.value = code.value.replace(/\D/g, "").slice(0, 6); if (code.value.length === 6) submitAuth(); });
    $("sheet").querySelectorAll("[data-go]").forEach(function (b) {
      b.addEventListener("click", function () {
        var go = b.getAttribute("data-go");
        s.error = "";
        if (go === "email") { s.step = "email"; }
        else { s.mode = go; s.step = go === "signin" ? "login" : "email"; }
        renderAuth();
      });
    });
    var rb = $("resend"); if (rb) rb.addEventListener("click", function () { if (A.wait === 0) sendCode(); });
  }

  function fail(msg) { A.error = msg; A.busy = false; renderAuth(); }

  function sendCode() {
    A.busy = true; renderAuth();
    return api("auth/start", { email: A.email, purpose: A.mode === "reset" ? "reset" : "signup" }).then(function (r) {
      if (!r.ok) return fail(r.data.error || "Could not send the code.");
      A.busy = false; A.error = ""; A.step = "code"; renderAuth(); startResendTimer(60);
    });
  }

  function finishAuth(user) {
    state.user = user; closeSheet(); clearInterval(resendTimer);
    var then = A && A.then; A = null;
    loadMe().then(function () { if (then) then(); });
  }

  function submitAuth() {
    if (!A || A.busy) return;
    var s = A;
    if (s.step === "login") {
      s.email = $("aEmail").value.trim(); var pw = $("aPass").value;
      if (!s.email || !pw) return fail("Enter your email and password.");
      s.busy = true;
      api("auth/login", { email: s.email, password: pw }).then(function (r) {
        if (!r.ok) return fail(r.data.error || "Could not sign in.");
        finishAuth(r.data.user);
      });
    } else if (s.step === "email") {
      s.email = $("aEmail").value.trim();
      if (!s.email) return fail("Enter your email.");
      sendCode();
    } else if (s.step === "code") {
      var code = $("aCode").value;
      if (!/^\d{6}$/.test(code)) return fail("Enter the 6-digit code.");
      s.busy = true;
      api("auth/verify", { email: s.email, purpose: s.mode === "reset" ? "reset" : "signup", code: code }).then(function (r) {
        if (!r.ok) return fail(r.data.error || "That code is not right.");
        s.token = r.data.token; s.busy = false; s.error = ""; s.step = "password"; renderAuth();
      });
    } else if (s.step === "password") {
      var p = $("aPass").value;
      if (p.length < 8) return fail("Use at least 8 characters.");
      s.busy = true;
      api(s.mode === "reset" ? "auth/reset" : "auth/register", { email: s.email, token: s.token, password: p }).then(function (r) {
        if (!r.ok) { if (r.status === 400 || r.status === 409) { s.step = "email"; } return fail(r.data.error || "Could not finish."); }
        var fresh = s.mode !== "reset";
        finishAuth(r.data.user);
        toast(fresh ? "Account created" : "Password updated");
      });
    }
  }

  /** Run fn once the user is signed in, asking them to create an account first if needed. */
  function requireUser(fn) {
    if (state.user) return fn();
    openAuth("signup", fn);
  }

  /* ---------- views ---------- */
  function showView() {
    var uses = location.hash === "#get-uses";
    $("v-scan").hidden = uses; $("v-uses").hidden = !uses;
    window.scrollTo(0, 0);
  }
  function gotoUses() { location.hash = "get-uses"; showView(); }
  function gotoScan() { location.hash = ""; showView(); }
  window.addEventListener("hashchange", showView);

  /* ---------- store ---------- */
  function untilText(ms) {
    var m = Math.max(1, Math.ceil(ms / 60000)), h = Math.floor(m / 60);
    return h > 0 ? h + "h " + (m % 60) + "m" : m + "m";
  }

  function renderStore() {
    var u = state.user;
    $("balance").innerHTML = u
      ? '<div class="balance">' + BOLT + "<b>" + u.uses + "</b><span>" + (u.uses === 1 ? "use" : "uses") + ' left</span><div class="who"><span>' + esc(u.email) + '</span><button class="linkbtn" id="signout" type="button">Sign out</button></div></div>'
      : '<div class="balance">' + BOLT + '<span>Sign in to see your uses.</span></div><button class="btn" id="mkAcct" type="button">Create account</button>';
    var so = $("signout"); if (so) so.addEventListener("click", signOut);
    var mk = $("mkAcct"); if (mk) mk.addEventListener("click", function () { openAuth("signup"); });

    var f = state.free, cool = f && f.nextAt && f.nextAt > Date.now();
    var html = '<li class="plan free"><div><div class="pn">' + state.freeUses + ' free uses</div><div class="pe">Quick task</div></div><span class="pill gold">Free</span>' +
      '<button class="buy gold" id="freeBtn" type="button"' + (cool ? " disabled" : "") + ">" + (cool ? "In " + esc(untilText(f.nextAt - Date.now())) : "Get free") + "</button></li>";
    state.packs.forEach(function (p, i) {
      var price = p.pence / 100, each = Math.round(p.pence / p.uses * 10) / 10, save = Math.round((1 - p.pence / (p.uses * 30)) * 100);
      html += '<li class="plan"><div><div class="pn">' + p.uses + (p.uses === 1 ? " use" : " uses") + '</div><div class="pe">' + each + "p each</div></div>" +
        (save > 0 ? '<span class="pill good">Save ' + save + "%</span>" : "<span></span>") +
        '<button class="buy" type="button" data-i="' + i + '" aria-label="Buy ' + p.uses + (p.uses === 1 ? " use" : " uses") + " for £" + price.toFixed(2) + '">£' + price.toFixed(2) + "</button></li>";
    });
    $("plans").innerHTML = html;
  }

  $("plans").addEventListener("click", function (e) {
    if (e.target.closest("#freeBtn")) return startFree();
    var b = e.target.closest(".buy[data-i]"); if (!b) return;
    var p = state.packs[+b.getAttribute("data-i")];
    requireUser(function () {
      b.disabled = true;
      api("checkout", { uses: p.uses }).then(function (r) {
        b.disabled = false;
        if (!r.ok || !/^https:\/\//.test(r.data.url || "")) return toast(r.data.error || "Could not start checkout.");
        try { sessionStorage.setItem("pbc-uses-before", String(state.user.uses)); } catch (x) {}
        location.href = r.data.url;
      });
    });
  });

  function startFree() {
    requireUser(function () {
      api("free/start", {}).then(function (r) {
        if (r.status === 429) { loadMe(); return toast("You already claimed free uses recently."); }
        if (!r.ok || !/^https:\/\//.test(r.data.url || "")) return toast(r.data.error || "Free uses are not available right now.");
        location.href = r.data.url;
      });
    });
  }

  function signOut() {
    api("auth/logout", {}).then(function () { state.user = null; state.free = null; state.result = null; ["rug", "map", "mom", "copy"].forEach(function (id) { $(id).hidden = true; }); renderHeader(); renderStore(); gotoScan(); toast("Signed out"); });
  }

  /* ---------- results ---------- */
  function rowsHtml(rows) {
    return '<ul class="checks">' + rows.map(function (r) {
      return "<li>" + (ICON[r.status] || ICON.na) + '<span class="name">' + esc(r.label) + '</span><span class="val">' + esc(r.detail) + "</span></li>";
    }).join("") + "</ul>";
  }
  function reasonsHtml(list) { return '<ol class="reasons">' + list.map(function (x) { return "<li>" + esc(x) + "</li>"; }).join("") + "</ol>"; }

  function hashStr(s) { var h = 2166136261; for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
  function rng(seed) { var a = seed; return function () { a |= 0; a = a + 0x6D2B79F5 | 0; var t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

  /** Bubble sizes come from each holder's share of supply. The layout is packed outward from the pool. */
  function bubbleSvg(holders, seedStr) {
    var rand = rng(hashStr(seedStr));
    var col = { holder: "var(--good)", whale: "var(--warn)", insider: "var(--bad)", lp: "var(--muted)" };
    var items = holders.map(function (h) { return { type: col[h.type] ? h.type : "holder", r: clamp(7 + 5.2 * Math.sqrt(Math.max(h.pct, 0.05)), 8, 36) }; });
    items.sort(function (a, b) { return b.r - a.r; });
    var LP = 46, placed = [{ x: 0, y: 0, r: LP }];
    items.forEach(function (c) {
      var off = rand() * 360, done = false;
      for (var rr = LP + c.r + 4; rr < 600 && !done; rr += 1.5) {
        for (var a = 0; a < 360 && !done; a += 6) {
          var ang = (a + off) * Math.PI / 180, x = Math.cos(ang) * rr, y = Math.sin(ang) * rr;
          if (placed.every(function (p) { return Math.hypot(p.x - x, p.y - y) >= p.r + c.r + 3; })) { c.x = x; c.y = y; placed.push(c); done = true; }
        }
      }
    });
    var minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9;
    placed.forEach(function (p) { minX = Math.min(minX, p.x - p.r); maxX = Math.max(maxX, p.x + p.r); minY = Math.min(minY, p.y - p.r); maxY = Math.max(maxY, p.y + p.r); });
    var pad = 8, vb = [minX - pad, minY - pad, maxX - minX + pad * 2, maxY - minY + pad * 2].map(Math.round).join(" ");
    var circles = items.filter(function (c) { return c.x !== undefined; }).map(function (c) {
      return '<circle cx="' + c.x.toFixed(1) + '" cy="' + c.y.toFixed(1) + '" r="' + c.r.toFixed(1) + '" fill="' + col[c.type] + '" fill-opacity=".18" stroke="' + col[c.type] + '" stroke-width="1.6"/>';
    }).join("");
    return '<svg viewBox="' + vb + '" role="img" aria-label="Bubble map of the top holders around the liquidity pool">' +
      '<circle cx="0" cy="0" r="' + LP + '" fill="var(--surface)" stroke="var(--muted)" stroke-width="1.4" stroke-dasharray="4 4"/>' +
      '<text x="0" y="4" text-anchor="middle" font-family="JetBrains Mono, monospace" font-size="11" fill="var(--muted)">LP</text>' + circles + "</svg>";
  }

  function renderResult() {
    var r = state.result; if (!r) return;
    var rug = r.rug, mom = r.mom, t = r.token;
    var name = (t.symbol ? "<b>$" + esc(t.symbol) + "</b>" : "<b>" + esc(r.address.slice(0, 6)) + "…</b>") + (t.name ? " · " + esc(t.name) : "") + " · MC " + esc(money(t.mc));
    var rb = rug.band;

    $("rug").innerHTML =
      '<div class="cardhead"><span class="label">Rug risk score</span><span class="conf">Confidence: ' + esc(rug.confidence) + "</span></div>" +
      '<div class="token">' + name + "</div>" +
      '<div class="scorerow"><div class="score ' + tone(rb.tone) + '">' + rug.score + "<small>/100</small></div><span class=\"pill " + tone(rb.tone) + '">' + esc(rb.label) + "</span></div>" +
      '<div class="gauge" aria-hidden="true"><i style="left:' + clamp(rug.score, 3, 97) + '%"></i></div>' +
      reasonsHtml(rug.reasons) + rowsHtml(rug.rows);

    $("map").hidden = !r.holders.length;
    if (r.holders.length) {
      $("map").innerHTML = '<div class="label">Holder bubble map</div><div class="mapbox">' + bubbleSvg(r.holders, r.address) + "</div>" +
        '<div class="legend"><span class="dot-holder"><i></i>HOLDER</span><span class="dot-whale"><i></i>WHALE</span><span class="dot-insider"><i></i>INSIDER</span><span class="dot-lp"><i></i>LP / CONTRACT</span></div>';
    }

    if (mom) {
      var mb = mom.band;
      $("mom").innerHTML =
        '<div class="cardhead"><span class="label">Momentum score</span><span class="conf">Confidence: ' + esc(mom.confidence) + "</span></div>" +
        '<div class="scorerow"><div class="score ' + (mb.tone === "plain" ? "" : tone(mb.tone)) + '">' + mom.score + "<small>/100</small></div><span class=\"pill " + tone(mb.tone) + '">' + esc(mb.label) + "</span></div>" +
        '<div class="gauge mom" aria-hidden="true"><i style="left:' + clamp(mom.score, 3, 97) + '%"></i></div>' + reasonsHtml(mom.reasons) + rowsHtml(mom.rows);
    } else {
      $("mom").innerHTML = '<div class="label">Momentum score</div><p class="empty-note">No trading pair found for this token yet, so there is no market data to score.</p>';
    }
    ["rug", "mom", "copy"].forEach(function (id) { $(id).hidden = false; });
  }

  function showLoading() {
    $("rug").innerHTML = '<div class="label">Rug risk score</div><div class="skeleton">Running safety checks…</div>';
    $("map").innerHTML = '<div class="label">Holder bubble map</div><div class="skeleton">Reading holders…</div>';
    $("mom").innerHTML = '<div class="label">Momentum score</div><div class="skeleton">Reading buy and sell signals…</div>';
    ["rug", "map", "mom"].forEach(function (id) { $(id).hidden = false; });
    $("copy").hidden = true;
  }

  function outOfUses() {
    openSheet('<div class="bolt">' + BOLT + '</div><h2 id="sheetTitle">You are out of uses</h2><p>Each scan costs 1 use. Buy more to keep scanning.</p>' +
      '<button class="btn" id="sGet" type="button">Get more uses</button><button class="btn secondary" id="sClose" type="button">Not now</button>');
    $("sGet").addEventListener("click", function () { closeSheet(); gotoUses(); });
    $("sClose").addEventListener("click", closeSheet);
  }

  /* ---------- scan ---------- */
  function validAddr(a, chain) {
    return chain === "sol" ? /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a) : /^0x[0-9a-fA-F]{40}$/.test(a);
  }
  var progTimer = null;
  function progress(on) {
    var bar = $("bar"); clearInterval(progTimer);
    if (on) { var w = 8; bar.style.width = w + "%"; progTimer = setInterval(function () { w = Math.min(90, w + (90 - w) * 0.08); bar.style.width = w + "%"; }, 200); }
    else { bar.style.width = "100%"; setTimeout(function () { bar.style.width = "0"; }, 350); }
  }

  function scan() {
    if (state.scanning) return;
    var a = $("addr").value.trim(), err = $("err"), chain = state.chain;
    if (!a) { err.textContent = "Paste a token address to scan."; return; }
    if (!validAddr(a, chain)) { err.textContent = chain === "sol" ? "That does not look like a Solana address." : "That does not look like a 0x address."; return; }
    err.textContent = "";
    requireUser(function () {
      if (state.user.uses < 1) return outOfUses();
      state.scanning = true;
      var btn = $("scan"); btn.disabled = true; btn.textContent = "Scanning…"; showLoading(); progress(true);
      api("scan", { chain: chain, address: a }).then(function (r) {
        state.scanning = false; btn.disabled = false; btn.textContent = "Scan token"; progress(false);
        if (r.data && typeof r.data.uses === "number" && state.user) { state.user.uses = r.data.uses; renderHeader(); renderStore(); }
        if (r.ok) { state.result = r.data.result; renderResult(); return; }
        ["rug", "map", "mom"].forEach(function (id) { $(id).hidden = true; });
        if (r.status === 401) { state.user = null; renderHeader(); renderStore(); return openAuth("signin"); }
        if (r.status === 402) { loadMe(); return outOfUses(); }
        err.textContent = r.data.error || "Could not complete the scan.";
      });
    });
  }

  /* ---------- wiring ---------- */
  $("scan").addEventListener("click", scan);
  $("addr").addEventListener("keydown", function (e) { if (e.key === "Enter") scan(); });
  $("addr").addEventListener("input", function () { $("err").textContent = ""; });
  document.querySelectorAll('input[name="chain"]').forEach(function (r) {
    r.addEventListener("change", function () { state.chain = r.value; $("err").textContent = ""; });
  });
  $("back").addEventListener("click", gotoScan);
  $("copy").addEventListener("click", function () {
    var r = state.result, b = $("copy"); if (!r) return;
    var txt = (r.token.symbol ? "$" + r.token.symbol : r.address) + "\nRug risk: " + r.rug.score + "/100 (" + r.rug.band.label + ")" +
      (r.mom ? "\nMomentum: " + r.mom.score + "/100 (" + r.mom.band.label + ")" : "") + "\n" + r.rug.reasons.join("; ");
    function done(ok) { b.textContent = ok ? "Copied" : "Copy failed"; setTimeout(function () { b.textContent = "Copy summary"; }, 1500); }
    try { navigator.clipboard.writeText(txt).then(function () { done(true); }, function () { done(false); }); } catch (e) { done(false); }
  });

  /* ---------- returning from Stripe or LootLabs ---------- */
  var FREE_MSG = {
    ok: "Free uses added.",
    login: "Sign in first, then press Get free again.",
    none: "No free claim is waiting. Press Get free to start one.",
    "too-fast": "That was too quick. Finish the task, then try again.",
    expired: "That claim expired. Press Get free to start again.",
    cooldown: "You already claimed free uses recently."
  };
  function handleReturn() {
    var q = new URLSearchParams(location.search);
    if (!q.has("free") && !q.has("paid")) return;
    var free = q.get("free"), paid = q.get("paid");
    history.replaceState(null, "", location.pathname + (location.hash || ""));
    if (free) { toast(FREE_MSG[free] || "Done."); if (free === "ok") gotoUses(); }
    if (paid) {
      var before = NaN; try { before = Number(sessionStorage.getItem("pbc-uses-before")); } catch (e) {}
      var tries = 0; gotoUses(); toast("Payment received. Adding your uses…");
      var t = setInterval(function () {
        tries++;
        loadMe().then(function () {
          if (state.user && (Number.isNaN(before) ? tries > 1 : state.user.uses > before)) { clearInterval(t); toast("Uses added."); }
          else if (tries >= 15) { clearInterval(t); toast("Still processing. Your uses will appear shortly."); }
        });
      }, 2000);
    }
  }

  /* ---------- boot ---------- */
  showView(); renderHeader();
  api("config").then(function (r) { if (r.ok) { state.packs = r.data.packs; state.freeUses = r.data.freeUses; } return loadMe(); }).then(handleReturn);
})();
