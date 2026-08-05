(() => {
  const $ = (id) => document.getElementById(id);

  function toast(message, type = "ok") {
    const el = $("toast");
    if (!el) return;
    el.hidden = false;
    el.className = `toast ${type}`;
    el.textContent = message;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => {
      el.hidden = true;
    }, 3200);
  }

  function showMsg(text, isError) {
    const el = $("login-msg");
    el.hidden = false;
    el.textContent = text;
    el.className = `login-msg ${isError ? "error" : ""}`;
  }

  async function api(url, options = {}) {
    const res = await fetch(url, {
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
      ...options,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  $("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await api("/api/ui-login", {
        method: "POST",
        body: JSON.stringify({
          username: $("login-user").value.trim(),
          password: $("login-pass").value,
        }),
      });
      toast("Logged in");
      window.location.href = "/";
    } catch (err) {
      showMsg(err.message, true);
      toast(err.message, "error");
    }
  });
})();
