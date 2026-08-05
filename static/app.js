(() => {
  const cfg = window.__CLOUDS3__ || {};
  let currentBucket = "";
  let currentPrefix = "";
  let nextToken = "";
  let lastLink = "";
  let listAbort = null;
  let listSeq = 0;
  let listedFiles = 0;
  let listedFolders = 0;
  let listTruncated = false;
  let listAppended = false;
  let searchMode = false;
  let searchNextToken = "";
  let searchTruncated = false;

  const $ = (id) => document.getElementById(id);

  function toast(message, type = "ok") {
    const el = $("toast");
    el.hidden = false;
    el.className = `toast ${type}`;
    el.textContent = message;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => {
      el.hidden = true;
    }, 2800);
  }

  function setLoading(on) {
    $("objects-body").classList.toggle("is-loading", on);
    if (on) {
      $("objects-body").innerHTML = `<tr><td colspan="3" class="empty">Loading…</td></tr>`;
    }
  }

  function updatePath() {
    const pathEl = $("objects-path");
    if (!pathEl) return;
    if (!currentBucket) {
      pathEl.value = "";
      pathEl.placeholder = "s3://bucket-name/folder/  (or type bucket name above and List)";
    } else {
      pathEl.value = `s3://${currentBucket}/${currentPrefix || ""}`;
    }
    const hint = $("upload-path-hint");
    if (hint) {
      if (!currentBucket) {
        hint.textContent = "Uploads into: select a bucket / set path first";
      } else if (currentPrefix) {
        hint.textContent = `Uploads into: s3://${currentBucket}/${currentPrefix}`;
      } else {
        hint.textContent = `Uploads into: s3://${currentBucket}/ (bucket root)`;
      }
    }
    const back = $("btn-back");
    if (back) back.hidden = !currentPrefix;
    updateSearchScopeLabel();
  }

  function parsePathInput() {
    const raw = ($("objects-path").value || "").trim();
    if (!raw) {
      return {
        bucket: ($("bucket").value || currentBucket || "").trim(),
        prefix: "",
      };
    }
    let value = raw;
    if (value.startsWith("s3://")) value = value.slice(5);
    value = value.replace(/^\/+/, "");
    const slash = value.indexOf("/");
    if (slash < 0) {
      return { bucket: value, prefix: "" };
    }
    const bucket = value.slice(0, slash).trim();
    let prefix = value.slice(slash + 1);
    if (prefix && !prefix.endsWith("/")) prefix += "/";
    return { bucket, prefix };
  }

  function applyPathFromInput() {
    const { bucket, prefix } = parsePathInput();
    if (!bucket) {
      toast("Enter a bucket in the path or bucket field", "error");
      return;
    }
    $("bucket").value = bucket;
    openBucket(bucket, prefix);
  }

  function updateCount() {
    const more = listTruncated ? " · more available" : "";
    $("objects-count").innerHTML =
      `Total: <strong>${listedFiles}</strong> files · <strong>${listedFolders}</strong> folders${more}`;
  }

  function clearResult() {
    $("result").hidden = true;
    $("result-body").innerHTML = "";
    lastLink = "";
    clearInlineResults();
  }

  function resetBrowserState() {
    currentBucket = "";
    currentPrefix = "";
    nextToken = "";
    listedFiles = 0;
    listedFolders = 0;
    listTruncated = false;
    listAppended = false;
    $("bucket").value = "";
    $("upload-file").value = "";
    $("upload-key").value = "";
    if ($("folder-name")) $("folder-name").value = "";
    if ($("btn-back")) $("btn-back").hidden = true;
    $("bucket-list").innerHTML = "";
    $("objects-body").innerHTML =
      `<tr><td colspan="3" class="empty">Connect, pick a bucket, then click List.</td></tr>`;
    clearResult();
    updatePath();
    updateCount();
    $("workspace").hidden = true;
  }

  function setStatus(state, profile = "") {
    // state: "on" | "off" | "connecting"
    const pill = $("conn-pill");
    const labels = {
      on: "Connected",
      off: "Disconnected",
      connecting: "Connecting",
    };
    pill.textContent = labels[state] || state;
    pill.className = `pill ${state}`;
    if (state === "on") {
      if ($("profile-line")) $("profile-line").textContent = profile || "—";
      $("workspace").hidden = false;
    } else if (state === "off") {
      if ($("profile-line")) $("profile-line").textContent = "—";
      $("workspace").hidden = true;
    }
  }

  function setConnected(on, profile = "") {
    setStatus(on ? "on" : "off", profile);
  }

  async function api(url, options = {}) {
    const res = await fetch(url, {
      credentials: "same-origin",
      headers:
        options.body && !(options.body instanceof FormData)
          ? { "Content-Type": "application/json", ...(options.headers || {}) }
          : options.headers,
      ...options,
    });
    if (options.signal && options.signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    if (res.status === 401 && !url.includes("/api/ui-login")) {
      window.location.href = "/login";
      throw new Error("Login required");
    }
    const data = await res.json().catch(() => ({ ok: false, error: "Invalid response" }));
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
  }

  function clearInlineResults() {
    document.querySelectorAll(".file-inline-result").forEach((el) => {
      el.hidden = true;
      el.innerHTML = "";
    });
  }

  function showResult(fields, underKey = "") {
    lastLink = fields["Public Link"] || fields["Presigned URL"] || "";

    // Object actions (Link / Public / Presign) → show under that file row
    if (underKey) {
      clearInlineResults();
      if ($("result")) $("result").hidden = true;
      const row = Array.from(document.querySelectorAll("tr.file-row")).find(
        (el) => el.getAttribute("data-file-key") === underKey
      );
      const panel = row && row.querySelector(".file-inline-result");
      if (!panel) return;

      const url = lastLink || Object.values(fields).pop() || "";
      panel.innerHTML = `
        <p class="inline-url">${escapeHtml(url)}</p>
        <div class="inline-actions">
          ${lastLink ? `<button type="button" class="btn ghost small" data-copy-link>Copy link</button>` : ""}
          <button type="button" class="folder-toggle" data-collapse-result>Click for less</button>
        </div>`;
      panel.hidden = false;
      panel.scrollIntoView({ block: "nearest", behavior: "smooth" });
      return;
    }

    // Fallback (e.g. upload) → bottom result box
    const box = $("result");
    const body = $("result-body");
    if (!box || !body) return;
    body.innerHTML = "";
    Object.entries(fields).forEach(([k, v]) => {
      const dt = document.createElement("dt");
      dt.textContent = k;
      const dd = document.createElement("dd");
      dd.textContent = v;
      body.append(dt, dd);
    });
    box.hidden = false;
  }

  function formatSize(n) {
    if (n == null) return "—";
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  const LOCAL_KEYS_KEY = "cloud-s3.local-keys";

  function readLocalKeys() {
    try {
      const raw = localStorage.getItem(LOCAL_KEYS_KEY);
      const data = raw ? JSON.parse(raw) : {};
      return data && typeof data === "object" ? data : {};
    } catch {
      return {};
    }
  }

  function writeLocalKeys(map) {
    try {
      localStorage.setItem(LOCAL_KEYS_KEY, JSON.stringify(map || {}));
    } catch (_) {
      // private mode / quota — ignore
    }
  }

  function getLocalKeys(profile) {
    const entry = readLocalKeys()[profile];
    if (!entry || typeof entry !== "object") return null;
    const access = typeof entry.access_key === "string" ? entry.access_key.trim() : "";
    const secret = typeof entry.secret_key === "string" ? entry.secret_key : "";
    if (!access || !secret) return null;
    return { access_key: access, secret_key: secret };
  }

  function setLocalKeys(profile, accessKey, secretKey) {
    const map = readLocalKeys();
    if (accessKey && secretKey) {
      map[profile] = { access_key: accessKey, secret_key: secretKey };
    } else {
      delete map[profile];
    }
    writeLocalKeys(map);
  }

  function clearLocalKeys(profile) {
    setLocalKeys(profile, "", "");
  }

  function toggleKeyFields() {
    // Always show key fields so saved values can be viewed/edited
    const manual = $("manual-keys");
    if (manual) {
      manual.hidden = false;
      manual.classList.remove("is-hidden");
    }
  }

  function refreshLocalKeysUi() {
    const profile = $("profile") ? $("profile").value : "";
    const saved = getLocalKeys(profile);
    if ($("saved-row")) $("saved-row").hidden = !saved;
    if ($("use-saved")) $("use-saved").checked = !!saved;
    if ($("save-keys")) $("save-keys").checked = true;
    if (saved) {
      $("access-key").value = saved.access_key;
      $("secret-key").value = saved.secret_key;
    } else {
      $("access-key").value = "";
      $("secret-key").value = "";
    }
    toggleKeyFields();
  }

  let profileFormMode = ""; // "add" | "edit"

  function fillProfileSelect(profiles, selectedId = "") {
    const sel = $("profile");
    if (!sel) return;
    const keep = selectedId || sel.value;
    sel.innerHTML = (profiles || [])
      .map(
        (p) =>
          `<option value="${escapeHtml(p.id)}"${p.id === keep ? " selected" : ""}>${escapeHtml(
            p.label
          )}</option>`
      )
      .join("");
    if (keep && ![...sel.options].some((o) => o.value === keep) && sel.options.length) {
      sel.selectedIndex = 0;
    }
  }

  function hideProfileForm() {
    profileFormMode = "";
    if ($("profile-form")) $("profile-form").hidden = true;
    if ($("profile-label")) $("profile-label").value = "";
    if ($("profile-id")) $("profile-id").value = "";
  }

  function showProfileForm(mode) {
    profileFormMode = mode;
    const form = $("profile-form");
    if (!form) return;
    form.hidden = false;
    if (mode === "edit") {
      const sel = $("profile");
      const opt = sel && sel.selectedOptions[0];
      if ($("profile-id")) $("profile-id").value = sel ? sel.value : "";
      if ($("profile-label")) $("profile-label").value = opt ? opt.textContent : "";
    } else {
      if ($("profile-id")) $("profile-id").value = "";
      if ($("profile-label")) $("profile-label").value = "";
    }
    if ($("profile-label")) $("profile-label").focus();
  }

  async function saveProfileForm() {
    const label = ($("profile-label") && $("profile-label").value.trim()) || "";
    const id = ($("profile-id") && $("profile-id").value.trim()) || "";
    if (!id) {
      toast("Profile id is required", "error");
      return;
    }
    try {
      let data;
      if (profileFormMode === "edit") {
        const currentId = $("profile").value;
        data = await api(`/api/profiles/${encodeURIComponent(currentId)}`, {
          method: "PUT",
          body: JSON.stringify({ id, label: label || id }),
        });
        toast("Profile updated");
      } else {
        data = await api("/api/profiles", {
          method: "POST",
          body: JSON.stringify({ id, label: label || id }),
        });
        toast("Profile added");
      }
      fillProfileSelect(data.profiles, (data.profile && data.profile.id) || id);
      hideProfileForm();
      refreshLocalKeysUi();
    } catch (e) {
      toast(e.message, "error");
    }
  }

  async function removeSelectedProfile() {
    const sel = $("profile");
    if (!sel || !sel.value) {
      toast("Select a profile first", "error");
      return;
    }
    const label = sel.selectedOptions[0] ? sel.selectedOptions[0].textContent : sel.value;
    if (!confirm(`Remove profile "${label}"?`)) return;
    try {
      const removedId = sel.value;
      const data = await api(`/api/profiles/${encodeURIComponent(removedId)}`, {
        method: "DELETE",
      });
      clearLocalKeys(removedId);
      fillProfileSelect(data.profiles);
      hideProfileForm();
      refreshLocalKeysUi();
      toast("Profile removed");
    } catch (e) {
      toast(e.message, "error");
    }
  }

  function renderBuckets(buckets) {
    const list = $("bucket-list");
    const frag = document.createDocumentFragment();
    buckets.forEach((b) => {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = b.name;
      if (b.name === currentBucket) btn.classList.add("active");
      btn.addEventListener("click", () => {
        $("bucket").value = b.name;
        openBucket(b.name, "");
      });
      li.appendChild(btn);
      frag.appendChild(li);
    });
    list.replaceChildren(frag);
  }

  async function connect() {
    const btn = $("btn-connect");
    btn.disabled = true;
    btn.textContent = "Connecting…";
    setStatus("connecting");
    const profile = $("profile").value;
    const saveKeys = !!($("save-keys") && $("save-keys").checked);
    // Prefer whatever is currently in the fields (pre-filled from local save, or edited)
    let accessKey = $("access-key").value.trim();
    let secretKey = $("secret-key").value;
    if ((!accessKey || !secretKey) && $("use-saved") && $("use-saved").checked) {
      const saved = getLocalKeys(profile);
      if (saved) {
        accessKey = accessKey || saved.access_key;
        secretKey = secretKey || saved.secret_key;
      }
    }
    const payload = {
      profile,
      access_key: accessKey,
      secret_key: secretKey,
      endpoint: ($("endpoint") ? $("endpoint").value.trim() : "") || cfg.defaultEndpoint || "",
    };
    try {
      const data = await api("/api/connect", { method: "POST", body: JSON.stringify(payload) });
      if (saveKeys) {
        setLocalKeys(profile, accessKey, secretKey);
      }
      refreshLocalKeysUi();
      if ($("endpoint") && data.endpoint) {
        $("endpoint").value = data.endpoint;
        $("endpoint").readOnly = true;
        if ($("btn-edit-endpoint")) $("btn-edit-endpoint").textContent = "Edit";
        if ($("btn-reset-endpoint")) $("btn-reset-endpoint").hidden = true;
      }
      resetBrowserState();
      setConnected(true, data.profile);
      $("objects-body").innerHTML =
        `<tr><td colspan="3" class="empty">Pick a bucket from the list (or type a name and click List).</td></tr>`;
      toast(`Connected as ${data.profile}`);
      if (data.buckets) renderBuckets(data.buckets);
    } catch (e) {
      setConnected(false);
      toast(e.message, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "Connect";
    }
  }

  async function disconnect() {
    try {
      await api("/api/disconnect", { method: "POST", body: "{}" });
    } catch (_) {
      // still clear local UI even if the API call fails
    }
    if (listAbort) listAbort.abort();
    listSeq += 1;
    setConnected(false);
    resetBrowserState();
    toast("Disconnected");
  }

  async function loadBuckets() {
    const data = await api("/api/buckets");
    renderBuckets(data.buckets || []);
  }

  async function openBucket(name, prefix = "", append = false) {
    const bucketName = (name || $("bucket").value || "").trim();
    if (!bucketName) {
      toast("Select or type a bucket name first", "error");
      return;
    }

    currentBucket = bucketName;
    if (!append) {
      currentPrefix = prefix;
      nextToken = "";
      listedFiles = 0;
      listedFolders = 0;
      listTruncated = false;
      listAppended = false;
      searchMode = false;
      searchNextToken = "";
      searchTruncated = false;
      setSearchUi(false);
      if (listAbort) listAbort.abort();
      listAbort = new AbortController();
      setLoading(true);
      clearResult();
      updateCount();
    }

    $("bucket").value = currentBucket;
    updatePath();
    if ($("btn-back")) $("btn-back").hidden = !currentPrefix;
    document.querySelectorAll("#bucket-list button").forEach((btn) => {
      btn.classList.toggle("active", btn.textContent === currentBucket);
    });

    const seq = ++listSeq;
    try {
      const params = new URLSearchParams({
        bucket: currentBucket,
        prefix: currentPrefix,
      });
      if (append && nextToken) params.set("continuation_token", nextToken);
      const data = await api(`/api/objects?${params.toString()}`, {
        signal: append ? undefined : listAbort.signal,
      });
      if (seq !== listSeq) return;
      nextToken = data.next_token || "";
      listTruncated = !!data.is_truncated;
      updatePath();
      renderObjects(data.objects || [], append, !!data.is_truncated);
    } catch (e) {
      if (e.name === "AbortError") return;
      if (seq !== listSeq) return;
      toast(e.message, "error");
      if (!append) {
        listedFiles = 0;
        listedFolders = 0;
        listTruncated = false;
        updateCount();
        $("objects-body").innerHTML = `<tr><td colspan="3" class="empty">${escapeHtml(e.message)}</td></tr>`;
      }
    } finally {
      $("objects-body").classList.remove("is-loading");
    }
  }

  function parentPrefix(prefix) {
    if (!prefix) return "";
    const parts = prefix.replace(/\/$/, "").split("/");
    parts.pop();
    return parts.length ? `${parts.join("/")}/` : "";
  }

  function renderObjects(objects, append = false, showPageMore = false) {
    const body = $("objects-body");
    const pageFiles = objects.filter((o) => o.type === "file").length;
    const pageFolders = objects.filter((o) => o.type === "folder").length;
    if (!append) {
      listedFiles = pageFiles;
      listedFolders = pageFolders;
      listAppended = false;
    } else {
      listedFiles += pageFiles;
      listedFolders += pageFolders;
      listAppended = true;
    }
    updateCount();

    const oldMore = body.querySelector("tr.page-more-row");
    if (oldMore) oldMore.remove();

    if (!objects.length && !append) {
      body.innerHTML = `<tr><td colspan="3" class="empty">No objects in this path.</td></tr>`;
      return;
    }

    const rows = objects
      .map((obj) => {
        const label = escapeHtml(obj.key.slice(currentPrefix.length) || obj.key);
        const size = obj.type === "folder" ? "—" : formatSize(obj.size);
        const modified = obj.modified ? new Date(obj.modified).toLocaleString() : "—";
        if (obj.type === "folder") {
          return `<tr class="folder-row">
            <td class="name">
              <button type="button" class="linkish folder" data-open-folder="${escapeHtml(obj.key)}">${label}</button>
            </td>
            <td>${size}</td>
            <td>${modified}</td>
          </tr>`;
        }
        return `<tr class="file-row" data-file-key="${escapeHtml(obj.key)}">
          <td class="name">
            <span class="file-label">${label}</span>
            <div class="actions">
              <button type="button" class="btn ghost small" data-act="preview" data-key="${escapeHtml(obj.key)}">Preview</button>
              <button type="button" class="btn ghost small" data-act="download" data-key="${escapeHtml(obj.key)}">Download</button>
              <button type="button" class="btn ghost small" data-act="public" data-key="${escapeHtml(obj.key)}">Public</button>
              <button type="button" class="btn ghost small" data-act="link" data-key="${escapeHtml(obj.key)}">Link</button>
              <button type="button" class="btn ghost small" data-act="presign" data-key="${escapeHtml(obj.key)}">Presign</button>
              <button type="button" class="btn danger small" data-act="delete" data-key="${escapeHtml(obj.key)}">Delete</button>
            </div>
            <div class="file-inline-result" hidden></div>
          </td>
          <td>${size}</td>
          <td>${modified}</td>
        </tr>`;
      })
      .join("");

    if (append) body.insertAdjacentHTML("beforeend", rows);
    else body.innerHTML = rows;

    const showMore = !searchMode && (showPageMore || listTruncated);
    const showLess = !searchMode && listAppended;
    const showSearchMore = searchMode && searchTruncated;
    if (showMore || showLess || showSearchMore) {
      body.insertAdjacentHTML(
        "beforeend",
        `<tr class="page-more-row"><td colspan="3">
          <div class="page-pager">
            ${showMore ? `<button type="button" class="folder-toggle" id="btn-load-more">Click for more</button>` : ""}
            ${showLess ? `<button type="button" class="folder-toggle" id="btn-load-less">Click for less</button>` : ""}
            ${showSearchMore ? `<button type="button" class="folder-toggle" id="btn-search-more">Click for more</button>` : ""}
          </div>
        </td></tr>`
      );
      const moreBtn = $("btn-load-more");
      if (moreBtn) moreBtn.onclick = () => openBucket(currentBucket, currentPrefix, true);
      const lessBtn = $("btn-load-less");
      if (lessBtn) lessBtn.onclick = () => openBucket(currentBucket, currentPrefix, false);
      const searchMore = $("btn-search-more");
      if (searchMore) searchMore.onclick = () => runSearch(true);
    }
  }

  function updateSearchScopeLabel() {
    const scope = ($("search-scope") && $("search-scope").value) || "folder";
    const label = $("search-scope-label");
    if (!label) return;
    if (scope === "bucket") {
      label.textContent = currentBucket
        ? `entire bucket (s3://${currentBucket}/)`
        : "entire bucket";
    } else {
      label.textContent = currentBucket
        ? `current folder (s3://${currentBucket}/${currentPrefix || ""})`
        : "current folder";
    }
  }

  function setSearchUi(active, metaText = "") {
    searchMode = active;
    if ($("btn-clear-search")) $("btn-clear-search").hidden = !active;
    const meta = $("search-meta");
    if (meta) {
      meta.hidden = !metaText;
      meta.textContent = metaText;
    }
    updateSearchScopeLabel();
  }

  async function runSearch(append = false) {
    if (!currentBucket) {
      toast("Select a bucket first", "error");
      return;
    }
    const scope = ($("search-scope") && $("search-scope").value) || "folder";
    const params = new URLSearchParams({
      bucket: currentBucket,
      scope,
      prefix: currentPrefix || "",
      q: ($("search-q") && $("search-q").value.trim()) || "",
      file_type: ($("filter-type") && $("filter-type").value) || "all",
      min_size: ($("filter-min-size") && $("filter-min-size").value) || "",
      max_size: ($("filter-max-size") && $("filter-max-size").value) || "",
      uploader: ($("filter-uploader") && $("filter-uploader").value.trim()) || "",
    });
    const after = $("filter-after") && $("filter-after").value;
    const before = $("filter-before") && $("filter-before").value;
    if (after) params.set("modified_after", `${after}T00:00:00`);
    if (before) params.set("modified_before", `${before}T23:59:59`);
    if (append && searchNextToken) params.set("continuation_token", searchNextToken);

    if (!append) {
      setLoading(true);
      listedFiles = 0;
      listedFolders = 0;
    }
    try {
      const data = await api(`/api/search?${params.toString()}`);
      searchNextToken = data.next_token || "";
      searchTruncated = !!data.is_truncated;
      const scopeText = data.scope_label || (scope === "bucket" ? "entire bucket" : "current folder");
      let meta = `Searching ${scopeText} · scanned ${data.scanned || 0} keys · ${
        (data.objects || []).length
      } shown`;
      if (data.scan_capped) meta += " · scan capped (narrow filters or load more)";
      setSearchUi(true, meta);
      renderObjects(data.objects || [], append, false);
      if (!(data.objects || []).length && !append) {
        $("objects-body").innerHTML =
          `<tr><td colspan="3" class="empty">No matches in ${escapeHtml(scopeText)}.</td></tr>`;
      }
    } catch (e) {
      toast(e.message, "error");
      if (!append) setSearchUi(false);
    } finally {
      setLoading(false);
    }
  }

  function clearSearch() {
    searchMode = false;
    searchNextToken = "";
    searchTruncated = false;
    setSearchUi(false);
    if ($("search-q")) $("search-q").value = "";
    if (currentBucket) openBucket(currentBucket, currentPrefix, false);
  }

  function closePreview() {
    const modal = $("preview-modal");
    const body = $("preview-body");
    if (body) body.innerHTML = "";
    if (modal) modal.hidden = true;
  }

  async function openPreview(key) {
    const modal = $("preview-modal");
    const body = $("preview-body");
    const title = $("preview-title");
    const sub = $("preview-sub");
    if (!modal || !body) return;
    title.textContent = key.split("/").pop() || key;
    sub.textContent = key;
    body.innerHTML = `<p class="empty">Loading preview…</p>`;
    modal.hidden = false;

    try {
      const meta = await api(
        `/api/preview-meta?bucket=${encodeURIComponent(currentBucket)}&key=${encodeURIComponent(key)}`
      );
      if (!meta.previewable) {
        body.innerHTML = `<p class="empty">Preview not available for this file (${escapeHtml(
          meta.kind || "other"
        )}${meta.kind === "text" ? ", too large" : ""}). Use Download.</p>`;
        return;
      }
      const src = `/api/preview?bucket=${encodeURIComponent(currentBucket)}&key=${encodeURIComponent(
        key
      )}`;
      sub.textContent = `${key} · ${formatSize(meta.size)} · ${meta.kind}${
        meta.uploader ? ` · uploader ${meta.uploader}` : ""
      }`;
      if (meta.kind === "image") {
        body.innerHTML = `<img src="${src}" alt="${escapeHtml(key)}" />`;
      } else if (meta.kind === "pdf") {
        body.innerHTML = `<iframe src="${src}" title="PDF preview"></iframe>`;
      } else if (meta.kind === "video") {
        body.innerHTML = `<video controls src="${src}"></video>`;
      } else if (meta.kind === "audio") {
        body.innerHTML = `<audio controls src="${src}"></audio>`;
      } else if (meta.kind === "text") {
        const resp = await fetch(src, { credentials: "same-origin" });
        if (!resp.ok) {
          const data = await resp.json().catch(() => ({}));
          throw new Error(data.error || `Preview failed (${resp.status})`);
        }
        const text = await resp.text();
        body.innerHTML = `<pre>${escapeHtml(text)}</pre>`;
      } else {
        body.innerHTML = `<p class="empty">Preview not supported.</p>`;
      }
    } catch (e) {
      body.innerHTML = `<p class="empty">${escapeHtml(e.message)}</p>`;
    }
  }

  async function createFolder() {
    const parsed = parsePathInput();
    const bucket = (parsed.bucket || $("bucket").value || currentBucket || "").trim();
    if (!bucket) {
      toast("Select a bucket first", "error");
      return;
    }
    let prefix = parsed.prefix || "";
    if (prefix && !prefix.endsWith("/")) prefix += "/";
    const folderInput = $("folder-name");
    const folderName = (folderInput ? folderInput.value : "").trim();
    if (!folderName) {
      toast("Enter a folder name in the box above New folder", "error");
      if (folderInput) folderInput.focus();
      return;
    }
    try {
      const data = await api("/api/mkdir", {
        method: "POST",
        body: JSON.stringify({
          bucket,
          name: folderName,
          prefix,
        }),
      });
      toast(`Folder created: ${data.key}`);
      if (folderInput) folderInput.value = "";
      currentBucket = bucket;
      currentPrefix = prefix;
      $("bucket").value = bucket;
      openBucket(bucket, prefix);
    } catch (e) {
      toast(e.message, "error");
    }
  }

  async function onObjectAction(act, key) {
    try {
      if (act === "preview") {
        await openPreview(key);
        return;
      }
      if (act === "download") {
        window.location.href = `/api/download?bucket=${encodeURIComponent(currentBucket)}&key=${encodeURIComponent(key)}`;
        return;
      }
      if (act === "public") {
        const data = await api("/api/make-public", {
          method: "POST",
          body: JSON.stringify({ bucket: currentBucket, key }),
        });
        showResult(
          {
            "Bucket Name": data.bucket,
            "Object Name": data.key,
            "Public Link": data.public_url,
          },
          key
        );
        toast("File is public");
        return;
      }
      if (act === "link") {
        const data = await api(
          `/api/public-link?bucket=${encodeURIComponent(currentBucket)}&key=${encodeURIComponent(key)}`
        );
        showResult(
          {
            "Bucket Name": data.bucket,
            "Object Name": data.key,
            "Public Link": data.public_url,
          },
          key
        );
        return;
      }
      if (act === "presign") {
        const data = await api("/api/presign", {
          method: "POST",
          body: JSON.stringify({ bucket: currentBucket, key, expires: 3600 }),
        });
        showResult(
          {
            "Bucket Name": data.bucket,
            "Object Name": data.key,
            "Presigned URL": data.presigned_url,
            Expires: `${data.expires}s`,
          },
          key
        );
        toast("Presigned URL ready");
        return;
      }
      if (act === "delete") {
        if (!confirm(`Delete ${key}?`)) return;
        await api("/api/delete", {
          method: "POST",
          body: JSON.stringify({ bucket: currentBucket, key }),
        });
        toast("Deleted");
        openBucket(currentBucket, currentPrefix);
      }
    } catch (e) {
      toast(e.message, "error");
    }
  }

  async function upload() {
    const file = $("upload-file").files[0];
    if (!file) {
      toast("Choose a file first", "error");
      return;
    }

    // Prefer the editable path so users can change folder without navigating
    const parsed = parsePathInput();
    const bucket = (parsed.bucket || $("bucket").value || currentBucket || "").trim();
    if (!bucket) {
      toast("Select a bucket first", "error");
      return;
    }
    let prefix = parsed.prefix || "";
    if (prefix && !prefix.endsWith("/")) prefix += "/";
    currentBucket = bucket;
    currentPrefix = prefix;
    $("bucket").value = bucket;
    updatePath();

    const custom = $("upload-key").value.trim().replace(/^\/+/, "");
    const baseName = (file.name || "upload.bin").replace(/\\/g, "/").split("/").pop();
    const objectKey = custom
      ? custom.includes("/")
        ? custom
        : `${prefix}${custom}`
      : `${prefix}${baseName}`;

    const btn = $("btn-upload");
    btn.disabled = true;
    btn.textContent = "Uploading…";

    const fd = new FormData();
    fd.append("bucket", bucket);
    fd.append("prefix", prefix);
    fd.append("key", objectKey);
    fd.append("file", file, baseName);

    try {
      const data = await api("/api/upload", { method: "POST", body: fd });
      showResult({
        "Bucket Name": data.bucket,
        "Object Name": data.key,
        Size: `${data.size ?? "?"} bytes`,
        "Public Link": data.public_url,
      });
      toast(`Uploaded to ${data.key}`);
      $("upload-file").value = "";
      $("upload-key").value = "";
      const slash = data.key.lastIndexOf("/");
      const refreshPrefix = slash >= 0 ? data.key.slice(0, slash + 1) : "";
      await openBucket(data.bucket, refreshPrefix);
    } catch (e) {
      toast(e.message, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "Upload file";
    }
  }

  $("objects-body").addEventListener("click", (e) => {
    const collapseBtn = e.target.closest("[data-collapse-result]");
    if (collapseBtn) {
      const panel = collapseBtn.closest(".file-inline-result");
      if (panel) {
        panel.hidden = true;
        panel.innerHTML = "";
      }
      return;
    }
    const copyBtn = e.target.closest("[data-copy-link]");
    if (copyBtn) {
      if (!lastLink) {
        toast("Nothing to copy", "error");
        return;
      }
      navigator.clipboard.writeText(lastLink).then(
        () => toast("Copied"),
        () => toast("Copy failed", "error")
      );
      return;
    }
    const openBtn = e.target.closest("[data-open-folder]");
    if (openBtn) {
      openBucket(currentBucket, openBtn.getAttribute("data-open-folder"));
      return;
    }
    const actBtn = e.target.closest("[data-act]");
    if (actBtn) onObjectAction(actBtn.getAttribute("data-act"), actBtn.getAttribute("data-key"));
  });

  $("btn-connect").addEventListener("click", connect);
  $("btn-disconnect").addEventListener("click", disconnect);
  if ($("btn-edit-endpoint")) {
    $("btn-edit-endpoint").addEventListener("click", () => {
      const input = $("endpoint");
      const resetBtn = $("btn-reset-endpoint");
      const editBtn = $("btn-edit-endpoint");
      if (!input) return;
      if (input.readOnly) {
        input.readOnly = false;
        input.focus();
        input.select();
        editBtn.textContent = "Done";
        if (resetBtn) resetBtn.hidden = false;
      } else {
        input.readOnly = true;
        editBtn.textContent = "Edit";
        if (resetBtn) resetBtn.hidden = true;
      }
    });
  }
  if ($("btn-reset-endpoint")) {
    $("btn-reset-endpoint").addEventListener("click", () => {
      const input = $("endpoint");
      const def =
        (input && input.getAttribute("data-default")) ||
        cfg.defaultEndpoint ||
        "http://127.0.0.1:9000";
      if (input) {
        input.value = def;
        input.focus();
      }
    });
  }
  $("profile").addEventListener("change", refreshLocalKeysUi);
  if ($("use-saved")) $("use-saved").addEventListener("change", toggleKeyFields);
  if ($("btn-add-profile")) $("btn-add-profile").addEventListener("click", () => showProfileForm("add"));
  if ($("btn-edit-profile")) $("btn-edit-profile").addEventListener("click", () => showProfileForm("edit"));
  if ($("btn-remove-profile")) $("btn-remove-profile").addEventListener("click", removeSelectedProfile);
  if ($("btn-save-profile")) $("btn-save-profile").addEventListener("click", saveProfileForm);
  if ($("btn-cancel-profile")) $("btn-cancel-profile").addEventListener("click", hideProfileForm);
  $("btn-refresh-buckets").addEventListener("click", () =>
    loadBuckets().catch((e) => toast(e.message, "error"))
  );
  $("btn-open-bucket").addEventListener("click", () => {
    const typed = $("bucket").value.trim();
    if (typed) openBucket(typed, "");
    else applyPathFromInput();
  });
  $("btn-list-objects").addEventListener("click", () => applyPathFromInput());
  $("btn-back").addEventListener("click", () => openBucket(currentBucket, parentPrefix(currentPrefix)));
  if ($("btn-search")) $("btn-search").addEventListener("click", () => runSearch(false));
  if ($("btn-clear-search")) $("btn-clear-search").addEventListener("click", clearSearch);
  if ($("search-scope")) {
    $("search-scope").addEventListener("change", updateSearchScopeLabel);
  }
  if ($("search-q")) {
    $("search-q").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        runSearch(false);
      }
    });
  }
  if ($("btn-close-preview")) $("btn-close-preview").addEventListener("click", closePreview);
  if ($("preview-modal")) {
    $("preview-modal").addEventListener("click", (e) => {
      if (e.target === $("preview-modal")) closePreview();
    });
  }
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closePreview();
  });
  $("objects-path").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      applyPathFromInput();
    }
  });
  $("objects-path").addEventListener("change", () => {
    // Keep upload hint in sync when user edits path without listing yet
    const parsed = parsePathInput();
    const hint = $("upload-path-hint");
    if (!hint) return;
    if (!parsed.bucket) {
      hint.textContent = "Uploads into: select a bucket / set path first";
    } else if (parsed.prefix) {
      hint.textContent = `Uploads into: s3://${parsed.bucket}/${parsed.prefix}`;
    } else {
      hint.textContent = `Uploads into: s3://${parsed.bucket}/ (bucket root)`;
    }
  });
  $("btn-upload").addEventListener("click", upload);
  $("btn-new-folder").addEventListener("click", createFolder);
  if ($("folder-name")) {
    $("folder-name").addEventListener("keydown", (e) => {
      if (e.key === "Enter") createFolder();
    });
  }
  $("btn-copy-result").addEventListener("click", async () => {
    if (!lastLink) {
      toast("No link to copy", "error");
      return;
    }
    await navigator.clipboard.writeText(lastLink);
    toast("Copied");
  });

  if ($("btn-ui-logout")) {
    $("btn-ui-logout").addEventListener("click", async () => {
      try {
        await api("/api/ui-logout", { method: "POST", body: "{}" });
      } catch (_) {}
      window.location.href = "/login";
    });
  }

  if (cfg.connected) {
    setConnected(true, ($("profile-line") && $("profile-line").textContent) || "");
    updatePath();
    updateCount();
    loadBuckets().catch((e) => toast(e.message, "error"));
  } else {
    updatePath();
    updateCount();
  }
  refreshLocalKeysUi();
})();
