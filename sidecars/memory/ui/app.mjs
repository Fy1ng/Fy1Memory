/**
 * Self-contained zero-build Web UI renderer for Antigravity Sidecar:
 * - mode='aux'  ('/')     : compact AUX_PANE inspector (live session recall, pending review, quick search/save)
 * - mode='full' ('/full') : full SIDEBAR manager (filters, editor, profile, Dreaming diffs, settings)
 *
 * Client JS lives in standalone ./client.js (syntax-checked directly by node --check, zero template escaping)
 * and is embedded verbatim into the HTML so it works in http://, plugin://, and blob: SafeContentFrame views.
 *
 * All internal CSS variables use the --fm-* namespace so they NEVER collide with Antigravity host theme tokens
 * (--background, --foreground, --muted, --muted-foreground, --accent, --border, --primary, --radius, etc.)
 * injected inline onto document.documentElement by /preload.js.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_JS_PATH = path.join(__dirname, 'client.js');

export function readClientScript() {
  return fs.readFileSync(CLIENT_JS_PATH, 'utf8');
}

export function renderMemoryUiHtml({ mode = 'aux', version = '0.1.0' } = {}) {
  const isFull = mode === 'full';
  const title = isFull ? 'Fy1 Memory - 记忆管理中心' : 'Fy1 Memory';
  const clientScript = readClientScript().replace(/<\/script/gi, '<\\/script');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title}</title>
<script src="/preload.js"></script>
<style>
  :root {
    color-scheme: light;
    /* Surfaces (follow host theme tokens pushed by /preload.js onto :root) */
    --fm-bg: var(--background, #f7f7f8);
    --fm-surface: var(--card, #ffffff);
    --fm-surface-2: var(--secondary, #ecedf0);
    --fm-border: var(--border, rgba(0, 0, 0, 0.12));
    --fm-card-border: var(--card-border, var(--border, rgba(0, 0, 0, 0.12)));

    /* Typography colors (strictly foreground tokens, NEVER host --muted / --accent fill tokens) */
    --fm-text: var(--foreground, #1d1f21);
    --fm-text-2: var(--secondary-foreground, var(--foreground, #374151));
    --fm-muted: var(--muted-foreground, #5a6472);

    /* Primary accent + contrast foreground */
    --fm-primary: var(--primary, #1d64d8);
    --fm-primary-fg: var(--primary-foreground, #ffffff);
    --fm-primary-soft: color-mix(in srgb, var(--fm-primary) 13%, transparent);
    --fm-primary-border: color-mix(in srgb, var(--fm-primary) 38%, transparent);

    /* High-contrast status hues tuned for Light theme */
    --fm-ok: var(--success, #127a4d);
    --fm-ok-soft: color-mix(in srgb, var(--fm-ok) 12%, transparent);
    --fm-ok-border: color-mix(in srgb, var(--fm-ok) 36%, transparent);
    --fm-warn: var(--warning, #9a5b04);
    --fm-warn-soft: color-mix(in srgb, var(--fm-warn) 13%, transparent);
    --fm-warn-border: color-mix(in srgb, var(--fm-warn) 38%, transparent);
    --fm-danger: var(--error, var(--destructive, #c62828));
    --fm-danger-soft: color-mix(in srgb, var(--fm-danger) 12%, transparent);
    --fm-danger-border: color-mix(in srgb, var(--fm-danger) 38%, transparent);

    --fm-hover: color-mix(in srgb, var(--fm-text) 6%, transparent);
    --fm-radius: 10px;
    --fm-font: var(--font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif);
    --fm-mono: var(--editor-font-family, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  }

  :root[data-theme="dark"] {
    color-scheme: dark;
    --fm-bg: var(--background, #14161a);
    --fm-surface: var(--card, #1c1f26);
    --fm-surface-2: var(--secondary, #252a34);
    --fm-border: var(--border, rgba(255, 255, 255, 0.14));
    --fm-card-border: var(--card-border, var(--border, rgba(255, 255, 255, 0.14)));
    --fm-text: var(--foreground, #e6e9ef);
    --fm-text-2: var(--secondary-foreground, var(--foreground, #d1d6df));
    --fm-muted: var(--muted-foreground, #9aa3b2);
    --fm-primary: var(--primary, #5b9cf6);
    --fm-primary-fg: var(--primary-foreground, #ffffff);
    --fm-ok: var(--success, #34d399);
    --fm-warn: var(--warning, #fbbf24);
    --fm-danger: var(--error, var(--destructive, #f87171));
    --fm-hover: color-mix(in srgb, var(--fm-text) 8%, transparent);
  }

  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; height: 100%;
    background: var(--fm-bg) !important;
    color: var(--fm-text) !important;
    font-family: var(--fm-font) !important;
    font-size: 13px; line-height: 1.5;
    -webkit-font-smoothing: antialiased;
  }
  .shell {
    display: flex; flex-direction: column; height: 100%;
    max-width: ${isFull ? '1280px' : '100%'}; margin: 0 auto;
    background: var(--fm-bg); color: var(--fm-text);
  }
  .topbar {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
    gap: 8px; padding: 10px 14px; border-bottom: 1px solid var(--fm-border);
    background: var(--fm-surface); position: sticky; top: 0; z-index: 10;
  }
  .brand { display: flex; align-items: center; gap: 8px; font-weight: 600; font-size: 14px; color: var(--fm-text); }
  .brand-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--fm-ok); display: inline-block; flex: none; }
  .brand-dot.warn { background: var(--fm-warn); }
  .brand-dot.err { background: var(--fm-danger); }
  .pills { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .pill {
    display: inline-flex; align-items: center; gap: 5px; padding: 3px 9px;
    border-radius: 999px; font-size: 11px; font-weight: 500;
    border: 1px solid var(--fm-border);
    background: var(--fm-surface-2); color: var(--fm-text-2); white-space: nowrap;
  }
  .pill.ok { color: var(--fm-ok); background: var(--fm-ok-soft); border-color: var(--fm-ok-border); }
  .pill.warn { color: var(--fm-warn); background: var(--fm-warn-soft); border-color: var(--fm-warn-border); }
  .pill.accent { color: var(--fm-primary); border-color: var(--fm-primary-border); background: var(--fm-primary-soft); cursor: pointer; }
  .pill.clickable { cursor: pointer; }
  .pill.clickable:hover { filter: brightness(1.06); }

  .tabs {
    display: flex; gap: 2px; padding: 6px 12px 0; border-bottom: 1px solid var(--fm-border);
    background: var(--fm-surface); overflow-x: auto;
  }
  .tab {
    padding: 7px 12px; cursor: pointer; font-size: 12px; font-weight: 500;
    color: var(--fm-muted); border: none; background: transparent;
    border-bottom: 2px solid transparent; white-space: nowrap;
  }
  .tab:hover { color: var(--fm-text); }
  .tab.active { color: var(--fm-text); font-weight: 600; border-bottom-color: var(--fm-primary); }
  .badge {
    display: inline-block; min-width: 16px; padding: 0 5px; margin-left: 4px;
    border-radius: 999px; font-size: 10px; font-weight: 600; text-align: center;
    background: var(--fm-primary-soft); color: var(--fm-primary);
  }
  .badge.warn { background: var(--fm-warn-soft); color: var(--fm-warn); }

  .main { flex: 1; overflow-y: auto; padding: 12px 14px 28px; }
  .toolbar { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; align-items: center; }
  input[type="text"], input[type="password"], input[type="number"], select, textarea {
    background: var(--fm-surface-2); color: var(--fm-text); border: 1px solid var(--fm-border);
    border-radius: 7px; padding: 6px 10px; font-family: inherit; font-size: 12px;
    outline: none;
  }
  input::placeholder, textarea::placeholder { color: var(--fm-muted); opacity: 0.85; }
  select option { background: var(--fm-surface); color: var(--fm-text); }
  input:focus, select:focus, textarea:focus { border-color: var(--fm-primary); }
  textarea { width: 100%; min-height: 92px; resize: vertical; font-family: var(--fm-font); line-height: 1.5; }
  .grow { flex: 1; min-width: 140px; }
  .check-row {
    display: flex; align-items: center; gap: 7px; font-size: 12px; color: var(--fm-text);
    cursor: pointer; padding: 4px 0;
  }
  .check-row input[type="checkbox"] { accent-color: var(--fm-primary); }

  .btn {
    padding: 6px 11px; border-radius: 7px; border: 1px solid var(--fm-border);
    background: var(--fm-surface-2); color: var(--fm-text); cursor: pointer;
    font-size: 12px; font-weight: 500; white-space: nowrap;
  }
  .btn:hover { border-color: var(--fm-primary); background: var(--fm-hover); }
  .btn.primary { background: var(--fm-primary); border-color: var(--fm-primary); color: var(--fm-primary-fg); }
  .btn.primary:hover { filter: brightness(1.06); background: var(--fm-primary); }
  .btn.ok { background: var(--fm-ok-soft); border-color: var(--fm-ok-border); color: var(--fm-ok); }
  .btn.danger { background: var(--fm-danger-soft); border-color: var(--fm-danger-border); color: var(--fm-danger); }
  .btn.sm { padding: 3px 8px; font-size: 11px; }
  .btn:disabled { opacity: 0.5; cursor: not-allowed; }
  .icon-btn {
    display: inline-flex; align-items: center; justify-content: center;
    width: 28px; height: 28px; padding: 0; border-radius: 7px;
    border: 1px solid transparent; background: transparent;
    color: var(--fm-muted); cursor: pointer; flex: none;
    transition: background-color 0.14s, color 0.14s, border-color 0.14s;
  }
  .icon-btn:hover { background: var(--fm-hover); color: var(--fm-text); border-color: var(--fm-border); }
  .icon-btn:focus-visible { outline: none; border-color: var(--fm-primary); color: var(--fm-text); }

  .error-banner {
    background: var(--fm-danger-soft); border: 1px solid var(--fm-danger-border);
    color: var(--fm-text); border-radius: var(--fm-radius); padding: 10px 12px;
    margin-bottom: 12px; font-size: 12px;
  }

  .card {
    background: var(--fm-surface); border: 1px solid var(--fm-card-border);
    border-radius: var(--fm-radius); padding: 11px 13px; margin-bottom: 10px;
    transition: border-color 0.14s, background-color 0.14s;
  }
  .card.conflict { border-color: var(--fm-warn-border); }
  .card.selected {
    border-color: var(--fm-primary-border);
    background: color-mix(in srgb, var(--fm-primary) 6%, var(--fm-surface));
  }
  .card-head {
    display: flex; justify-content: space-between; align-items: flex-start; gap: 8px;
    margin-bottom: 6px;
  }
  .card-head-left { display: flex; align-items: flex-start; gap: 9px; min-width: 0; flex: 1; }
  .card-select-cb {
    width: 15px; height: 15px; margin: 2px 0 0 0; cursor: pointer;
    accent-color: var(--fm-primary); flex: none;
  }
  .card-title { font-weight: 600; font-size: 13px; color: var(--fm-text); word-break: break-word; }

  .batch-bar {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
    gap: 8px; padding: 8px 11px; margin-bottom: 10px;
    border-radius: 9px; border: 1px solid var(--fm-border);
    background: var(--fm-surface);
  }
  .batch-bar.has-selection {
    border-color: var(--fm-primary-border);
    background: color-mix(in srgb, var(--fm-primary) 7%, var(--fm-surface));
  }
  .batch-group { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .batch-master {
    display: inline-flex; align-items: center; gap: 6px;
    font-size: 12px; font-weight: 500; color: var(--fm-text); cursor: pointer; user-select: none;
  }
  .batch-master input[type="checkbox"] {
    width: 15px; height: 15px; accent-color: var(--fm-primary); cursor: pointer; margin: 0;
  }
  .batch-count { font-size: 12px; color: var(--fm-muted); margin-left: 2px; }
  .batch-bar.has-selection .batch-count { color: var(--fm-primary); font-weight: 600; }
  .card-meta { display: flex; flex-wrap: wrap; gap: 5px; margin-bottom: 6px; font-size: 11px; color: var(--fm-muted); }
  .tag {
    padding: 1px 6px; border-radius: 5px; background: var(--fm-surface-2);
    border: 1px solid var(--fm-border); font-size: 10.5px; color: var(--fm-text-2);
  }
  .tag.explicit, .tag.manual_ui { color: var(--fm-ok); background: var(--fm-ok-soft); border-color: var(--fm-ok-border); }
  .tag.auto { color: var(--fm-primary); background: var(--fm-primary-soft); border-color: var(--fm-primary-border); }
  .tag.pending_review { color: var(--fm-warn); background: var(--fm-warn-soft); border-color: var(--fm-warn-border); }
  .tag.superseded, .tag.archived { opacity: 0.72; }
  .card-body { white-space: pre-wrap; word-break: break-word; font-size: 12.5px; color: var(--fm-text); }
  .card-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 9px; align-items: center; }

  .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; }
  .stat-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: 8px; margin-bottom: 12px; }
  .stat-box { background: var(--fm-surface); border: 1px solid var(--fm-card-border); border-radius: 9px; padding: 10px 12px; }
  .stat-num { font-size: 19px; font-weight: 700; color: var(--fm-text); }
  .stat-lbl { font-size: 11px; color: var(--fm-muted); margin-top: 2px; }

  .form-row { margin-bottom: 10px; }
  .form-row label { display: block; font-size: 11.5px; color: var(--fm-muted); margin-bottom: 4px; }
  .empty { text-align: center; padding: 28px 16px; color: var(--fm-muted); font-size: 12.5px; }
  .toast {
    position: fixed; bottom: 14px; right: 14px; padding: 8px 14px; border-radius: 8px;
    background: var(--fm-text); color: var(--fm-bg); font-size: 12px; font-weight: 500;
    border: 1px solid var(--fm-border);
    box-shadow: 0 8px 24px rgba(0,0,0,0.28); opacity: 0; pointer-events: none; transition: opacity 0.2s; z-index: 99;
  }
  .toast.show { opacity: 1; }
  .mono { font-family: var(--fm-mono); font-size: 11px; }
  .muted { color: var(--fm-muted); }
  .conflict-box {
    margin-top: 8px; padding: 8px 10px; border-radius: 7px;
    background: var(--fm-warn-soft); border: 1px dashed var(--fm-warn-border);
    color: var(--fm-text); font-size: 11.5px;
  }
  .modal-backdrop {
    position: fixed; inset: 0; background: rgba(0,0,0,0.55);
    display: none; align-items: center; justify-content: center; padding: 16px; z-index: 50;
  }
  .modal-backdrop.open { display: flex; }
  .modal-backdrop.confirm-layer { z-index: 65; }
  .modal {
    width: 100%; max-width: 560px; max-height: 88vh; overflow-y: auto;
    background: var(--fm-surface); color: var(--fm-text);
    border: 1px solid var(--fm-card-border);
    border-radius: 12px; padding: 16px;
  }
  .modal.confirm-modal { max-width: 420px; }
  .modal-footer {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    margin-top: 12px; flex-wrap: wrap;
  }
  .modal-footer-right { display: flex; align-items: center; gap: 8px; margin-left: auto; }
  .confirm-msg { font-size: 13px; color: var(--fm-text); line-height: 1.6; margin: 8px 0 4px; word-break: break-word; }
  .confirm-warn { font-size: 11.5px; color: var(--fm-danger); margin-top: 4px; }
</style>
</head>
<body>
<div class="shell">
  <header class="topbar">
    <div class="brand">
      <span id="healthDot" class="brand-dot"></span>
      <span>Fy1 Memory</span>
      <span class="muted mono" style="font-size:10.5px;">v${version}</span>
    </div>
    <div class="pills">
      <span id="embedPill" class="pill clickable" title="点击预热/重试本地向量模型">向量: 检测中</span>
      <button class="btn sm" id="refreshBtn">刷新</button>
    </div>
  </header>

  <nav class="tabs" id="tabBar"></nav>
  <main class="main" id="mainView">
    <div class="empty">正在加载 Fy1 Memory...</div>
  </main>
</div>

<div class="modal-backdrop" id="editModal">
  <div class="modal">
    <div class="card-head" style="align-items:center;">
      <div class="card-title" id="modalTitle">编辑记忆卡片</div>
      <button class="icon-btn" id="closeModalBtn" type="button" aria-label="关闭" title="关闭">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
          <path d="M4 4l8 8M12 4l-8 8"/>
        </svg>
      </button>
    </div>
    <div class="form-row">
      <label>标题</label>
      <input type="text" id="editTitle" style="width:100%;" />
    </div>
    <div class="grid-2">
      <div class="form-row">
        <label>归属</label>
        <select id="editScope" style="width:100%;">
          <option value="global">全局</option>
          <option value="project">当前项目</option>
        </select>
      </div>
      <div class="form-row">
        <label>分类</label>
        <select id="editType" style="width:100%;">
          <option value="user">个人偏好 (背景/硬件/习惯)</option>
          <option value="feedback">协作纠偏 (规则/沟通偏好)</option>
          <option value="project">项目决策 (架构/长期约束)</option>
          <option value="dead_end">排错踩坑 (关键根因与解法)</option>
          <option value="reference">外部参考 (服务器/入口指针)</option>
        </select>
      </div>
    </div>
    <div class="grid-2">
      <div class="form-row">
        <label>标签 (逗号分隔)</label>
        <input type="text" id="editTags" style="width:100%;" placeholder="windows, antigravity" />
      </div>
      <div class="form-row">
        <label>重要度 (1-5)</label>
        <input type="number" id="editImportance" min="1" max="5" value="4" style="width:100%;" />
      </div>
    </div>
    <div class="form-row">
      <label>内容正文 (Markdown)</label>
      <textarea id="editBody" rows="6"></textarea>
    </div>
    <div class="modal-footer">
      <button class="btn danger" id="deleteEditBtn" type="button" style="display:none;">彻底删除</button>
      <div class="modal-footer-right">
        <button class="btn" id="cancelEditBtn" type="button">取消</button>
        <button class="btn primary" id="saveEditBtn" type="button">保存</button>
      </div>
    </div>
  </div>
</div>

<div class="modal-backdrop confirm-layer" id="confirmModal">
  <div class="modal confirm-modal" role="dialog" aria-modal="true" aria-labelledby="confirmTitle">
    <div class="card-head" style="align-items:center;">
      <div class="card-title" id="confirmTitle">确认操作</div>
      <button class="icon-btn" id="closeConfirmBtn" type="button" aria-label="关闭" title="关闭">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
          <path d="M4 4l8 8M12 4l-8 8"/>
        </svg>
      </button>
    </div>
    <div class="confirm-msg" id="confirmMessage"></div>
    <div class="confirm-warn" id="confirmSubtext">此操作将永久移除对应文件且不可撤销.</div>
    <div class="modal-footer">
      <div class="modal-footer-right">
        <button class="btn" id="cancelConfirmBtn" type="button">取消</button>
        <button class="btn danger" id="acceptConfirmBtn" type="button">确认彻底删除</button>
      </div>
    </div>
  </div>
</div>

<div class="toast" id="toast"></div>

<script>window.__FY1_MEMORY_FULL__ = ${isFull ? 'true' : 'false'};</script>
<script>
${clientScript}
</script>
</body>
</html>`;
}
