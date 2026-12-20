import { ENTRY_TABS } from "../data-models.js";
import { WorkspaceRepository } from "./workspace-repository.js";
import { TextEnrichmentService } from "./text-enrichment-service.js";

/**
 * GM-only synchronization of the active ClueBook workspace with a static
 * website repository on GitHub (cluebook.json + assets/cluebook/...).
 *
 * The module runs in the browser, so it cannot call git directly. It uses the
 * GitHub REST API with a fine-grained Personal Access Token (Contents: Read
 * and write) stored in a client-scoped Foundry setting on the GM's browser.
 *
 * After cluebook.json is committed, a GitHub Actions workflow in the website
 * repository runs import-cluebook.js + build.js and rebuilds the public site.
 */

const SETTING_KEY = "webSyncConfig";
const API_BASE = "https://api.github.com";

const DEFAULT_CONFIG = {
  repo: "",
  branch: "main",
  path: "cluebook.json",
  token: "",
  uploadImages: true,
  includeFoundryDocs: true,
  siteUrl: ""
};

let isSyncing = false;

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export class GitHubSyncService {
  // -------------------------------------------------------------------------
  // Configuration
  // -------------------------------------------------------------------------
  static getConfig() {
    let cfg = {};
    try {
      cfg = game.settings.get("ClueBook", SETTING_KEY) || {};
    } catch (err) {
      console.warn("ClueBook | WebSync: could not read settings:", err);
    }
    return { ...DEFAULT_CONFIG, ...cfg };
  }

  static async saveConfig(config) {
    const cfg = { ...DEFAULT_CONFIG, ...config };
    await game.settings.set("ClueBook", SETTING_KEY, cfg);
    return cfg;
  }

  static normalizeRepo(input) {
    let s = String(input || "").trim();
    if (!s) return "";
    // Accept full GitHub URLs as well as "owner/repo"
    const urlMatch = s.match(/github\.com[/:]([^/\s]+)\/([^/\s#?]+)/i);
    if (urlMatch) s = `${urlMatch[1]}/${urlMatch[2]}`;
    s = s.replace(/^https?:\/\//i, "").replace(/^github\.com\//i, "");
    s = s.replace(/\.git$/i, "").replace(/\/+$/g, "").replace(/^\/+/g, "");
    const parts = s.split("/").filter(Boolean);
    if (parts.length < 2) return "";
    return `${parts[0]}/${parts[1]}`;
  }

  static normalizePath(input) {
    let s = String(input || "cluebook.json").trim().replace(/\\/g, "/").replace(/^\/+/, "");
    if (!s) s = "cluebook.json";
    if (s.includes("..")) s = "cluebook.json";
    return s;
  }

  // -------------------------------------------------------------------------
  // UI: settings dialog / public action
  // -------------------------------------------------------------------------
  static async openConfigDialog({ app = null, thenSync = false } = {}) {
    const cfg = this.getConfig();
    const content = `
      <div style="display:flex;flex-direction:column;gap:12px;font-size:13px;line-height:1.45;">
        <p style="margin:0;color:#c7c7d6;">
          Синхронизация коммитит <b>cluebook.json</b> в GitHub и загружает новые картинки в
          <b>assets/cluebook/</b>. Секретные заметки мастера (gmNotes), скрытые карточки и секретные теги
          в публичный репозиторий не попадают. После коммита GitHub Actions пересобирает сайт.
        </p>
        <label style="display:flex;flex-direction:column;gap:4px;">
          <span>Репозиторий GitHub (owner/repo или ссылка)</span>
          <input type="text" name="repo" value="${esc(cfg.repo)}" placeholder="iii16092008i-maker/Stradh_Doska" style="width:100%;padding:6px 8px;background:rgba(0,0,0,0.3);border:1px solid rgba(255,255,255,0.2);border-radius:6px;color:#fff;">
        </label>
        <div style="display:flex;gap:10px;">
          <label style="flex:1;display:flex;flex-direction:column;gap:4px;">
            <span>Ветка</span>
            <input type="text" name="branch" value="${esc(cfg.branch || "main")}" placeholder="main" style="width:100%;padding:6px 8px;background:rgba(0,0,0,0.3);border:1px solid rgba(255,255,255,0.2);border-radius:6px;color:#fff;">
          </label>
          <label style="flex:1;display:flex;flex-direction:column;gap:4px;">
            <span>Путь к JSON в репозитории</span>
            <input type="text" name="path" value="${esc(cfg.path || "cluebook.json")}" placeholder="cluebook.json" style="width:100%;padding:6px 8px;background:rgba(0,0,0,0.3);border:1px solid rgba(255,255,255,0.2);border-radius:6px;color:#fff;">
          </label>
        </div>
        <label style="display:flex;flex-direction:column;gap:4px;">
          <span>Fine-grained GitHub PAT (право Contents: Read and write только на этот репозиторий)</span>
          <input type="password" name="token" value="" autocomplete="off" placeholder="${cfg.token ? "токен уже сохранён — оставьте пустым, чтобы не менять" : "github_pat_..."}" style="width:100%;padding:6px 8px;background:rgba(0,0,0,0.3);border:1px solid rgba(255,255,255,0.2);border-radius:6px;color:#fff;">
          <small style="color:#9a9aab;">Токен хранится только в настройках этого браузера (client-scope), не в мире Foundry и не в репозитории.</small>
        </label>
        <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
          <input type="checkbox" name="uploadImages" ${cfg.uploadImages !== false ? "checked" : ""}>
          <span>Загружать новые картинки в <b>assets/cluebook/</b> (сохраняя пути из ClueBook)</span>
        </label>
        <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
          <input type="checkbox" name="includeFoundryDocs" ${cfg.includeFoundryDocs !== false ? "checked" : ""}>
          <span>Переносить связанные предметы и документы Foundry (<b>@UUID[Item…]</b>, журналы, актёры)</span>
        </label>
        <label style="display:flex;flex-direction:column;gap:4px;">
          <span>Адрес сайта (необязательно, для подсказки после синхронизации)</span>
          <input type="text" name="siteUrl" value="${esc(cfg.siteUrl || "")}" placeholder="https://iii16092008i-maker.github.io/Stradh_Doska/" style="width:100%;padding:6px 8px;background:rgba(0,0,0,0.3);border:1px solid rgba(255,255,255,0.2);border-radius:6px;color:#fff;">
        </label>
      </div>`;

    new foundry.applications.api.DialogV2({
      classes: ["cluebook-window"],
      window: { title: "ClueBook — синхронизация с сайтом (GitHub)", icon: "fas fa-cloud-upload-alt", resizable: true },
      position: { width: 620, height: "auto" },
      content,
      buttons: [
        {
          action: "save",
          label: "💾 Сохранить настройки",
          icon: "fas fa-save",
          default: true,
          callback: async (event, button, dialog) => {
            const root = button?.form || dialog?.element || document;
            const repo = this.normalizeRepo(root.querySelector('[name="repo"]')?.value || "");
            const branch = (root.querySelector('[name="branch"]')?.value || "main").trim() || "main";
            const path = this.normalizePath(root.querySelector('[name="path"]')?.value || "cluebook.json");
            const tokenInput = (root.querySelector('[name="token"]')?.value || "").trim();
            const savedToken = this.getConfig().token || "";
            const newCfg = {
              repo,
              branch,
              path,
              token: tokenInput || savedToken,
              uploadImages: Boolean(root.querySelector('[name="uploadImages"]')?.checked),
              includeFoundryDocs: Boolean(root.querySelector('[name="includeFoundryDocs"]')?.checked),
              siteUrl: (root.querySelector('[name="siteUrl"]')?.value || "").trim()
            };
            if (!newCfg.repo) {
              ui.notifications.warn("Укажите репозиторий в формате owner/repo");
              return false;
            }
            if (!newCfg.token) {
              ui.notifications.warn("Укажите GitHub PAT (fine-grained token с правом Contents: Read and write)");
              return false;
            }
            await this.saveConfig(newCfg);
            try {
              await this.verifyRepositoryAccess(newCfg);
              ui.notifications.info(`Доступ к GitHub подтверждён: ${newCfg.repo} (${newCfg.branch})`);
            } catch (err) {
              ui.notifications.error(`Настройки сохранены, но проверка GitHub не пройдена: ${err.message}`);
              return false;
            }
            ui.notifications.info("Настройки синхронизации с сайтом сохранены");
            if (thenSync) {
              // Let the dialog close first, then run sync.
              setTimeout(() => this.syncFromApp(app), 50);
            }
            return true;
          }
        },
        {
          action: "cancel",
          label: "Отмена",
          icon: "fas fa-times"
        }
      ]
    }).render(true);
  }

  static async verifyRepositoryAccess(config) {
    const info = await this.githubRequest(config, "GET", `/repos/${config.repo}`);
    if (info?.__notFound) {
      throw new Error(`Репозиторий «${config.repo}» не найден или токен не имеет к нему доступа. Проверьте PAT (право Contents: Read and write) и название репозитория`);
    }
    if (info?.permissions && info.permissions.push === false) {
      throw new Error(`У токена нет прав на запись в «${config.repo}». Нужно право Contents: Read and write`);
    }
    const branch = config.branch || "main";
    const br = await this.githubRequest(config, "GET", `/repos/${config.repo}/branches/${encodeURIComponent(branch)}`);
    if (br?.__notFound) {
      throw new Error(`Ветка «${branch}» не найдена в репозитории «${config.repo}»`);
    }
    return info;
  }

  static async syncFromApp(app) {
    if (!game.user?.isGM) {
      ui.notifications.warn("Синхронизация с сайтом доступна только GM");
      return;
    }
    if (isSyncing) {
      ui.notifications.warn("Синхронизация уже выполняется, подождите…");
      return;
    }
    const cfg = this.getConfig();
    if (!cfg.repo || !cfg.token) {
      ui.notifications.info("Сначала укажите репозиторий и GitHub-токен");
      await this.openConfigDialog({ app, thenSync: true });
      return;
    }
    const repo = this.normalizeRepo(cfg.repo);
    if (!repo) {
      ui.notifications.error("Неверный формат репозитория: укажите owner/repo");
      return;
    }

    isSyncing = true;
    const started = Date.now();
    try {
      await this.verifyRepositoryAccess({ ...cfg, repo });
      const wsId = app?.state?.activeWorkspace || "personal";
      const targetInfo = WorkspaceRepository.resolveTarget(wsId);
      if (targetInfo && targetInfo.canRead === false) {
        ui.notifications.warn("Нет доступа к текущему воркспейсу");
        return;
      }
      const wsData = WorkspaceRepository.getData(wsId) || {};
      const wsSettings = WorkspaceRepository.getSettings(wsId) || {};
      const workspaceName = this.resolveWorkspaceName(app, wsId, targetInfo);

      const payload = this.buildPublicPayload(wsData, wsSettings, workspaceName);
      ui.notifications.info(`Синхронизация «${workspaceName}» с GitHub (${repo})…`);

      // 1. Resolve linked Foundry documents (Items, Journals, Actors, etc.)
      if (cfg.includeFoundryDocs !== false) {
        try {
          const docs = await this.collectFoundryDocs(payload);
          if (docs.length) {
            payload.foundryDocs = docs;
            console.info("ClueBook | WebSync: foundryDocs collected:", docs.map((d) => `${d.type}:${d.name}`));
          } else {
            console.info("ClueBook | WebSync: no linked Foundry documents resolved");
          }
        } catch (err) {
          console.warn("ClueBook | WebSync: foundryDocs collection failed:", err);
        }
      }

      // 2. Upload referenced images (optional)
      let imageStats = { uploaded: 0, skipped: 0, failed: [] };
      if (cfg.uploadImages !== false) {
        imageStats = await this.syncImages({ ...cfg, repo }, payload);
      }

      // 3. Commit cluebook.json (and trigger rebuild)
      const jsonStats = await this.commitJson({ ...cfg, repo }, payload);

      const parts = [jsonStats.changed ? `cluebook.json обновлён${jsonStats.commitSha ? ` (коммит ${jsonStats.commitSha.slice(0, 7)})` : ""}` : "cluebook.json без изменений"];
      if (imageStats.uploaded) parts.push(`картинок загружено: ${imageStats.uploaded}`);
      if (imageStats.skipped) parts.push(`картинок уже в репозитории: ${imageStats.skipped}`);
      if (imageStats.failed.length) parts.push(`не найдено файлов: ${imageStats.failed.length}`);
      if (payload.foundryDocs?.length) parts.push(`документов Foundry: ${payload.foundryDocs.length}`);
      const secs = ((Date.now() - started) / 1000).toFixed(1);
      const version = globalThis.game?.modules?.get?.("ClueBook")?.version || "?";
      ui.notifications.info(`ClueBook v${version}: синхронизация завершена за ${secs} с (${repo}@${cfg.branch || "main"}): ${parts.join(", ")}. GitHub Actions пересоберёт сайт.`);
      if (jsonStats.changed) console.info("ClueBook | WebSync: commit", jsonStats.commitSha, jsonStats.htmlUrl || "");
      if (imageStats.failed.length) {
        console.warn("ClueBook | WebSync: images not found / not uploaded:", imageStats.failed);
      }
      if (cfg.siteUrl) console.log("ClueBook | WebSync: site URL:", cfg.siteUrl);
    } catch (err) {
      const version = globalThis.game?.modules?.get?.("ClueBook")?.version || "?";
      console.error("ClueBook | WebSync error:", err);
      ui.notifications.error(`Ошибка синхронизации (ClueBook v${version}): ${err.message}`);
    } finally {
      isSyncing = false;
    }
  }

  static resolveWorkspaceName(app, wsId, targetInfo = null) {
    try {
      const target = targetInfo || WorkspaceRepository.resolveTarget(wsId);
      if (target?.kind === "shared" && target.journal) {
        return target.journal.name || "shared_board";
      }
      if (target?.kind === "playerPersonal" && target.doc) {
        return target.doc.getFlag("ClueBook", "personalWorkspaceName") || `${target.doc.name}_personal_board`;
      }
    } catch (err) { /* ignore */ }
    if (!wsId || wsId === "personal") {
      return game.user?.getFlag("ClueBook", "personalWorkspaceName") || "personal_board";
    }
    return wsId.replace(/[^\w.-]+/g, "_");
  }

  // -------------------------------------------------------------------------
  // Public-safe export (no GM secrets, hidden entries, secret tags)
  // -------------------------------------------------------------------------
  static buildPublicPayload(data, wsSettings, workspaceName) {
    const allFolders = data.folders || {};
    const folders = [];
    const visibleFolderIds = new Set();
    for (const [id, folder] of Object.entries(allFolders)) {
      if (!folder || typeof folder !== "object") continue;
      if (folder.isHidden) continue;
      if (Array.isArray(folder.visibleTo) && folder.visibleTo.length) continue;
      visibleFolderIds.add(id);
      const clean = foundry.utils.deepClone(folder);
      delete clean.isHidden;
      delete clean.visibleTo;
      folders.push({ id, ...clean });
    }

    const tags = [];
    const visibleTagIds = new Set();
    for (const [id, tag] of Object.entries(wsSettings?.tags || {})) {
      if (!tag || tag.isSecret) continue;
      const tagId = tag.id || id;
      tags.push({ id: tagId, name: tag.name || tagId, color: tag.color || "#7b61ff" });
      visibleTagIds.add(tagId);
      visibleTagIds.add(id);
    }

    const entries = [];
    for (const tab of ENTRY_TABS) {
      for (const [id, raw] of Object.entries(data[tab] || {})) {
        if (!raw || typeof raw !== "object") continue;
        if (raw.isHidden) continue;
        if (Array.isArray(raw.visibleTo) && raw.visibleTo.length) continue;
        if (raw.folderId && allFolders[raw.folderId] && !visibleFolderIds.has(raw.folderId)) continue;
        const copy = foundry.utils.deepClone(raw);
        delete copy.gmNotes;
        if (copy.folderId && !visibleFolderIds.has(copy.folderId)) copy.folderId = "";
        if (copy.img) copy.img = this.resolveImageException(copy.img);
        copy.tags = Array.isArray(raw.tags) ? raw.tags.filter((tagId) => visibleTagIds.has(tagId)) : [];
        entries.push({ id, tab, ...copy });
      }
    }

    const entryIds = new Set(entries.map((e) => e.id));
    const links = [];
    for (const link of Object.values(data.links || {})) {
      if (!link || !link.source || !link.target) continue;
      if (!entryIds.has(link.source) || !entryIds.has(link.target)) continue;
      links.push({
        source: link.source,
        target: link.target,
        label: link.label || "",
        style: link.style || "solid",
        color: link.color || ""
      });
    }

    return {
      version: "2.1",
      workspace: workspaceName,
      entries,
      folders,
      links,
      tags
    };
  }

  // -------------------------------------------------------------------------
  // Linked Foundry documents (@UUID[Item.xxx], {"type":"Item","uuid":"..."})
  // -------------------------------------------------------------------------
  // External image URLs that are always replaced with precommitted local copies
  // in the site repository (Foundry keeps the original URL in its data).
  static IMAGE_URL_EXCEPTIONS = {
    "https://static.wikia.nocookie.net/alberons-mistake/images/8/87/Silas_Aldrebb_(2).jpg/revision/latest?cb=20180605031452": "portraits/torgovets-bildred.webp"
  };

  static resolveImageException(value) {
    const key = String(value ?? "").trim();
    return this.IMAGE_URL_EXCEPTIONS[key] || value;
  }

  static UUID_PATTERNS = [
    /@UUID\[([^\]\s]+)\](?:\{([^}]*)\})?/g,
    /@(?:Actor|Item|JournalEntry|JournalEntryPage|Scene|RollTable|Cards|Macro|Playlist|Compendium)\[([^\]\s]+)\](?:\{([^}]*)\})?/g,
    /\{\s*"type"\s*:\s*"[^"]+"\s*,\s*"uuid"\s*:\s*"([^"]+)"\s*\}/g,
    /\{\s*"uuid"\s*:\s*"([^"]+)"\s*,\s*"type"\s*:\s*"[^"]+"\s*\}/g,
    /\bdata-uuid\s*=\s*["']([^"']+)["']/gi
  ];

  static TEXT_FIELDS = ["text", "note", "event", "name", "subtitle", "owner", "attitude", "caption"];

  static collectUuidsFromText(text) {
    const out = [];
    if (typeof text !== "string" || !text) return out;
    for (const regex of this.UUID_PATTERNS) {
      regex.lastIndex = 0;
      let match;
      while ((match = regex.exec(text))) {
        const uuid = (match[1] || "").trim();
        if (uuid && uuid.includes(".")) out.push(uuid);
      }
    }
    return out;
  }

  static stripSecrets(html) {
    if (!html) return "";
    return String(html)
      .replace(/<section\s+class=["']secret["'][^>]*>[\s\S]*?<\/section>/gi, "")
      .replace(/\[\[\/gm[\s\S]*?\]\]/gi, "");
  }

  static extractJournalPageHtml(page) {
    if (!page) return "";
    try {
      if (page.type === "image") {
        const src = page.src || page.system?.src || "";
        if (src) return `<p><img src="${esc(src)}" alt="${esc(page.name || "")}"></p>`;
      }
      const text = page.text;
      if (typeof text === "string") return text;
      if (text && typeof text === "object") {
        const content = text.content ?? text.markdown ?? text.value ?? "";
        if (content) return String(content);
      }
      return String(page.content ?? page.system?.description?.value ?? page.system?.description ?? "");
    } catch (err) {
      return "";
    }
  }

  static extractDescriptionHtml(doc) {
    const type = doc?.documentName || doc?.constructor?.name || "";
    let html = "";
    try {
      if (type === "Item") {
        const d = doc.system?.description;
        html = (d && typeof d === "object") ? (d.value ?? d.chat ?? d.unidentified ?? "") : (d ?? "");
      } else if (type === "Actor") {
        html = doc.system?.details?.biography?.value
          ?? doc.system?.details?.biography
          ?? doc.system?.biography?.value
          ?? doc.system?.biography
          ?? "";
      } else if (type === "JournalEntry") {
        const pages = doc.pages?.contents ?? (Array.isArray(doc.pages) ? doc.pages : []);
        if (pages.length) {
          html = pages.map((page) => {
            const body = this.extractJournalPageHtml(page);
            if (!body) return "";
            const title = page?.name ? `<h2>${esc(page.name)}</h2>` : "";
            return `${title}${body}`;
          }).filter(Boolean).join("\n");
        } else if (doc.content) {
          html = doc.content;
        }
      } else if (type === "JournalEntryPage") {
        html = this.extractJournalPageHtml(doc);
      } else if (type === "Scene") {
        html = doc.description || doc.flags?.ClueBook?.siteDescription || "";
      } else {
        html = doc.system?.description?.value ?? doc.system?.description ?? doc.description ?? "";
      }
    } catch (err) {
      console.warn("ClueBook | WebSync: could not extract description for", doc?.uuid, err);
    }
    if (typeof html !== "string") html = html == null ? "" : String(html);
    html = this.stripSecrets(html);
    if (html && !/<[a-z][\s\S]*>/i.test(html)) {
      html = html.split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, "<br>")}</p>`).join("\n");
    }
    return html;
  }

  static extractFoundryDoc(doc, requestedUuid) {
    const type = doc?.documentName || doc?.constructor?.name || String(requestedUuid || "").split(".")[0];
    const descriptionHtml = this.extractDescriptionHtml(doc);
    const plain = TextEnrichmentService.stripToPlainText(descriptionHtml).replace(/\s+/g, " ").trim();
    return {
      uuid: doc?.uuid || requestedUuid,
      requestedUuid,
      type,
      name: doc?.name || requestedUuid,
      img: doc?.img || doc?.texture?.src || doc?.thumbnail || "",
      descriptionHtml,
      descriptionText: plain.slice(0, 4000)
    };
  }

  static async resolveFoundryDocument(uuid) {
    const raw = String(uuid || "").trim();
    if (!raw) return null;
    const game = globalThis.game;

    // 1. Native Foundry resolvers (API differs between v12/v13/v14).
    const attempts = [];
    if (typeof globalThis.fromUuid === "function") attempts.push(() => globalThis.fromUuid(raw));
    const utils = globalThis.foundry?.utils;
    if (typeof utils?.fromUuid === "function") attempts.push(() => utils.fromUuid(raw));
    const documents = globalThis.foundry?.documents;
    if (typeof documents?.fromUuid === "function") attempts.push(() => documents.fromUuid(raw));
    if (typeof documents?.fromUuidSync === "function") attempts.push(() => documents.fromUuidSync(raw));
    for (const attempt of attempts) {
      try {
        const doc = await attempt();
        if (doc) return doc;
      } catch (err) {
        console.warn("ClueBook | WebSync: fromUuid failed for", raw, err);
      }
    }

    const parts = raw.split(".").filter(Boolean);
    if (!parts.length) return null;
    const id = parts[parts.length - 1];
    const collectionValues = (col) => {
      if (!col) return [];
      if (Array.isArray(col)) return col;
      if (Array.isArray(col.contents)) return col.contents;
      if (col instanceof Map) return [...col.values()];
      if (col instanceof Set) return [...col];
      try { return Array.from(col); } catch (err) { return []; }
    };

    // 2. Compendium.<packId>.<Type>.<id>
    if (parts[0] === "Compendium" && parts.length >= 4) {
      const pack = game?.packs?.get?.(parts[1]);
      const docId = parts[parts.length - 1];
      if (pack) {
        try {
          if (typeof pack.getDocument === "function") {
            const doc = await pack.getDocument(docId);
            if (doc) return doc;
          }
          const index = await pack.getIndex?.();
          const entry = index?.find?.((e) => (e._id || e.id) === docId);
          if (entry) return { ...entry, uuid: raw, documentName: parts[parts.length - 2] || entry.type };
        } catch (err) {
          console.warn("ClueBook | WebSync: compendium lookup failed for", raw, err);
        }
      }
    }

    // 3. World collections by id (also works if the UUID prefix is stale).
    const worldCollections = [
      () => game?.items?.get?.(id),
      () => game?.journal?.get?.(id),
      () => game?.actors?.get?.(id),
      () => game?.scenes?.get?.(id),
      () => game?.tables?.get?.(id),
      () => game?.macros?.get?.(id),
      () => game?.cards?.get?.(id),
      () => game?.playlists?.get?.(id),
      () => game?.users?.get?.(id),
      () => game?.folders?.get?.(id)
    ];
    for (const getter of worldCollections) {
      try {
        const doc = getter();
        if (doc) return doc;
      } catch (err) { /* try next */ }
    }

    // 4. Journal pages.
    for (const journal of collectionValues(game?.journal)) {
      try {
        const page = journal?.pages?.get?.(id);
        if (page) return page;
      } catch (err) { /* try next */ }
    }

    // 5. Items embedded in actors.
    for (const actor of collectionValues(game?.actors)) {
      try {
        const item = actor?.items?.get?.(id);
        if (item) return item;
        const found = collectionValues(actor?.items).find((it) => it?.id === id);
        if (found) return found;
      } catch (err) { /* try next */ }
    }

    // 6. Last resort: search every compendium for the id.
    for (const pack of collectionValues(game?.packs)) {
      try {
        if (typeof pack?.getDocument === "function") {
          try {
            const doc = await pack.getDocument(id);
            if (doc) return doc;
          } catch (err) { /* not in this pack */ }
        }
        const index = await pack?.getIndex?.();
        const entry = index?.find?.((e) => (e._id || e.id) === id);
        if (entry) return { ...entry, uuid: raw, documentName: entry.type || parts[0] };
      } catch (err) { /* try next pack */ }
    }

    return null;
  }

  static async collectFoundryDocs(payload) {
    const seen = new Set();
    const found = new Map();
    const queue = [];
    const enqueueFromText = (text) => {
      for (const uuid of this.collectUuidsFromText(text)) {
        if (seen.has(uuid)) continue;
        seen.add(uuid);
        queue.push(uuid);
      }
    };

    for (const entry of payload.entries || []) {
      for (const field of this.TEXT_FIELDS) enqueueFromText(entry[field]);
    }

    let processed = 0;
    while (queue.length && processed < 120) {
      const uuid = queue.shift();
      processed += 1;
      const doc = await this.resolveFoundryDocument(uuid);
      if (!doc) {
        console.warn("ClueBook | WebSync: could not resolve Foundry document", uuid);
        continue;
      }
      const info = this.extractFoundryDoc(doc, uuid);
      found.set(uuid, info);
      if (info.uuid && !found.has(info.uuid)) found.set(info.uuid, info);
      enqueueFromText(info.descriptionHtml);
    }
    // Deduplicate by canonical uuid
    const unique = new Map();
    for (const info of found.values()) {
      if (unique.has(info.uuid)) continue;
      unique.set(info.uuid, info);
    }
    return [...unique.values()];
  }

  // -------------------------------------------------------------------------
  // Images: fetch from Foundry data route and upload to assets/cluebook/...
  // -------------------------------------------------------------------------
  static normalizeAssetPath(src) {
    if (!src || typeof src !== "string") return null;
    let s = src.trim();
    if (!s || /^(https?:|data:|blob:|mailto:|javascript:)/i.test(s)) return null;
    s = s.split(/[?#]/)[0];
    if (!s) return null;
    try {
      s = decodeURIComponent(s);
    } catch (err) { /* keep as is */ }
    s = s.replace(/\\/g, "/").replace(/^\.?\//, "");
    if (!s || s.includes("..")) return null;
    // Assets shipped with the Foundry module/system themselves are not synced
    if (/^(modules|systems|scripts|styles|templates)\//i.test(s)) return null;
    if (s.startsWith("assets/cluebook/")) return null;
    return s;
  }

  static collectImagePaths(payload, docs) {
    const paths = new Set();
    const exceptionTargets = new Set(Object.values(this.IMAGE_URL_EXCEPTIONS));
    const add = (value) => {
      const mapped = this.resolveImageException(value);
      if (mapped !== value) return; // precommitted local exception asset in the site repo
      const local = String(value ?? "").trim().replace(/^\/+/, "");
      if (exceptionTargets.has(local)) return;
      const normalized = this.normalizeAssetPath(value);
      if (normalized) paths.add(normalized);
    };
    const scanHtml = (html) => {
      if (!html || typeof html !== "string") return;
      const re = /<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi;
      let match;
      while ((match = re.exec(html))) add(match[1]);
    };
    for (const entry of payload.entries || []) {
      if (entry.img) add(entry.img);
      for (const field of ["text", "note", "event", "subtitle", "caption"]) scanHtml(entry[field]);
    }
    for (const doc of docs || []) {
      if (doc.img) add(doc.img);
      scanHtml(doc.descriptionHtml);
    }
    return [...paths];
  }

  static async fetchFoundryAsset(path) {
    const candidates = [];
    const encoded = path.split("/").map((segment) => encodeURIComponent(segment)).join("/");
    try {
      if (globalThis.foundry?.utils?.getRoute) {
        const routeRaw = foundry.utils.getRoute(path);
        if (routeRaw) candidates.push(routeRaw);
        if (encoded !== path) {
          const routeEncoded = foundry.utils.getRoute(encoded);
          if (routeEncoded) candidates.push(routeEncoded);
        }
      }
    } catch (err) { /* ignore */ }
    candidates.push(`/${encoded}`, `/${path}`);
    const tried = new Set();
    for (const url of candidates) {
      if (!url || tried.has(url)) continue;
      tried.add(url);
      try {
        const res = await fetch(url, { credentials: "same-origin", cache: "no-store" });
        if (!res.ok) continue;
        const blob = await res.blob();
        return { bytes: new Uint8Array(await blob.arrayBuffer()), contentType: blob.type || "" };
      } catch (err) { /* try next */ }
    }
    return null;
  }

  static bytesToBase64(bytes) {
    const chunk = 0x8000;
    let binary = "";
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  static sha1Hex(input) {
    const bytes = input instanceof Uint8Array ? input : new TextEncoder().encode(String(input));
    const ml = bytes.length * 8;
    const withOne = bytes.length + 1;
    const total = ((withOne + 8 + 63) >> 6) << 6;
    const data = new Uint8Array(total);
    data.set(bytes, 0);
    data[bytes.length] = 0x80;
    const view = new DataView(data.buffer);
    view.setUint32(total - 8, Math.floor(ml / 0x100000000), false);
    view.setUint32(total - 4, ml >>> 0, false);
    let h0 = 0x67452301, h1 = 0xEFCDAB89, h2 = 0x98BADCFE, h3 = 0x10325476, h4 = 0xC3D2E1F0;
    const w = new Uint32Array(80);
    for (let offset = 0; offset < total; offset += 64) {
      for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
      for (let i = 16; i < 80; i++) {
        const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
        w[i] = (x << 1) | (x >>> 31);
      }
      let a = h0, b = h1, c = h2, d = h3, e = h4;
      for (let i = 0; i < 80; i++) {
        let f, k;
        if (i < 20) { f = (b & c) | (~b & d); k = 0x5A827999; }
        else if (i < 40) { f = b ^ c ^ d; k = 0x6ED9EBA1; }
        else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDC; }
        else { f = b ^ c ^ d; k = 0xCA62C1D6; }
        const temp = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) >>> 0;
        e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = temp;
      }
      h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0; h4 = (h4 + e) >>> 0;
    }
    return [h0, h1, h2, h3, h4].map((n) => n.toString(16).padStart(8, "0")).join("");
  }

  static gitBlobSha(bytes) {
    const prefix = new TextEncoder().encode(`blob ${bytes.length}\0`);
    const data = new Uint8Array(prefix.length + bytes.length);
    data.set(prefix, 0);
    data.set(bytes, prefix.length);
    return this.sha1Hex(data);
  }

  static encodeRepoPath(path) {
    return String(path).split("/").filter(Boolean).map((segment) => encodeURIComponent(segment)).join("/");
  }

  static async githubRequest(config, method, apiPath, body = null) {
    const headers = {
      "Authorization": `Bearer ${config.token}`,
      "Accept": "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28"
    };
    if (body) headers["Content-Type"] = "application/json";
    const response = await fetch(API_BASE + apiPath, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined
    });
    let data = null;
    try {
      data = await response.json();
    } catch (err) { /* no body */ }
    if (response.status === 404) {
      if (method === "GET") return { __notFound: true };
      throw new Error(`GitHub: не найдено (404). Проверьте репозиторий «${config.repo}», ветку «${config.branch || "main"}» и права токена (Contents: Read and write)`);
    }
    if (!response.ok) {
      const message = data?.message || `GitHub API ${response.status}`;
      const err = new Error(`${message} (HTTP ${response.status})`);
      err.status = response.status;
      if (response.status === 401) {
        err.message = `GitHub отклонил токен (401). Проверьте PAT и срок его действия`;
      } else if (response.status === 403) {
        err.message = `${message} (HTTP 403). Проверьте право Contents: Read and write у токена`;
      }
      throw err;
    }
    return data;
  }

  static async getRemoteFile(config, repoPath) {
    const url = `/repos/${config.repo}/contents/${this.encodeRepoPath(repoPath)}?ref=${encodeURIComponent(config.branch || "main")}`;
    const result = await this.githubRequest(config, "GET", url);
    if (result?.__notFound) return null;
    return result;
  }

  static async putRemoteFile(config, repoPath, base64Content, message, sha = null) {
    const url = `/repos/${config.repo}/contents/${this.encodeRepoPath(repoPath)}`;
    const body = {
      message,
      content: base64Content,
      branch: config.branch || "main"
    };
    if (sha) body.sha = sha;
    return this.githubRequest(config, "PUT", url, body);
  }

  static async syncImages(config, payload) {
    const docs = payload.foundryDocs || [];
    const paths = this.collectImagePaths(payload, docs);
    const stats = { uploaded: 0, skipped: 0, failed: [] };
    if (!paths.length) return stats;

    for (const assetPath of paths) {
      // Upload public ClueBook data images. Foundry default SVG icons are skipped:
      // they are not present in the website and not needed for the reader.
      if (/^icons\/svg\//i.test(assetPath)) continue;
      try {
        const asset = await this.fetchFoundryAsset(assetPath);
        if (!asset) {
          stats.failed.push(assetPath);
          continue;
        }
        const sha = await this.gitBlobSha(asset.bytes);
        const repoPath = `assets/cluebook/${assetPath}`;
        const existing = await this.getRemoteFile(config, repoPath);
        if (existing && existing.sha === sha) {
          stats.skipped += 1;
          continue;
        }
        await this.putRemoteFile(
          config,
          repoPath,
          this.bytesToBase64(asset.bytes),
          `ClueBook sync: image ${assetPath}`,
          existing?.sha || null
        );
        stats.uploaded += 1;
      } catch (err) {
        console.warn("ClueBook | WebSync: image upload failed for", assetPath, err);
        stats.failed.push(assetPath);
      }
    }
    return stats;
  }

  static async commitJson(config, payload) {
    const json = JSON.stringify(payload, null, 2) + "\n";
    const bytes = new TextEncoder().encode(json);
    const sha = await this.gitBlobSha(bytes);
    const repoPath = config.path || "cluebook.json";
    const existing = await this.getRemoteFile(config, repoPath);
    if (existing && existing.sha === sha) {
      return { changed: false };
    }
    const workspace = payload.workspace || "workspace";
    const result = await this.putRemoteFile(
      config,
      repoPath,
      this.bytesToBase64(bytes),
      `ClueBook sync: ${workspace} (${new Date().toISOString()})`,
      existing?.sha || null
    );
    if (!result || result.__notFound || !result.commit?.sha) {
      throw new Error("GitHub не подтвердил запись cluebook.json (нет данных коммита). Проверьте права токена Contents: Read and write и ветку");
    }
    return { changed: true, commitSha: result.commit.sha, htmlUrl: result.commit.html_url || "" };
  }
}
