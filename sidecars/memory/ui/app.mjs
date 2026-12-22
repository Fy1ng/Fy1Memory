/**
 * Self-contained zero-build Web UI renderer for Antigravity Sidecar:
 * - mode='aux'  ('/')     : compact AUX_PANE inspector (live session recall, pending review, quick search/save)
 * - mode='full' ('/full') : full SIDEBAR manager (filters, editor, profile, Dreaming diffs, settings)
 *
 * Client JS lives in standalone ./client.js (syntax-checked directly by node --check, zero template escaping)
 * and is embedded verbatim into the HTML so it works in http://, plugin://, and blob: SafeContentFrame views.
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
    --bg: var(--background, var(--vscode-sideBar-background, var(--ag-bg, #14161a)));
    --surface: var(--card, var(--vscode-editor-background, var(--ag-surface, #1c1f26)));
    --surface-2: var(--secondary, var(--vscode-input-background, #232730));
    --border: var(--border, var(--vscode-panel-border, rgba(128,128,128,0.22)));
    --text: var(--foreground, var(--vscode-foreground, #e6e9ef));
    --muted: var(--muted-foreground, var(--vscode-descriptionForeground, #9aa3b2));
    --accent: var(--primary, var(--vscode-focusBorder, #4f8cff));
    --accent-soft: rgba(79, 140, 255, 0.14);
    --ok: #34d399;
    --warn: #fbbf24;
    --danger: #f87171;
    --radius: 10px;
    --font: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; height: 100%;
    background: var(--bg); color: var(--text);
    font-family: var(--font); font-size: 13px; line-height: 1.5;
  }
  .shell {
    display: flex; flex-direction: column; height: 100%;
    max-width: ${isFull ? '1280px' : '100%'}; margin: 0 auto;
    background: var(--bg); color: var(--text);
  }
  .topbar {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
    gap: 8px; padding: 10px 14px; border-bottom: 1px solid var(--border);
    background: var(--surface); position: sticky; top: 0; z-index: 10;
  }
  .brand { display: flex; align-items: center; gap: 8px; font-weight: 600; font-size: 14px; }
  .brand-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--ok); display: inline-block; }
  .brand-dot.warn { background: var(--warn); }
  .brand-dot.err { background: var(--danger); }
  .pills { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .pill {
    display: inline-flex; align-items: center; gap: 5px; padding: 3px 9px;
    border-radius: 999px; font-size: 11px; border: 1px solid var(--border);
    background: var(--surface-2); color: var(--muted); white-space: nowrap;
  }
  .pill.ok { color: var(--ok); border-color: rgba(52,211,153,0.35); }
  .pill.warn { color: var(--warn); border-color: rgba(251,191,36,0.35); }
  .pill.accent { color: var(--accent); border-color: rgba(79,140,255,0.45); background: var(--accent-soft); cursor: pointer; }
  .pill.clickable { cursor: pointer; }
  .pill.clickable:hover { filter: brightness(1.12); }

  .tabs {
    display: flex; gap: 2px; padding: 6px 12px 0; border-bottom: 1px solid var(--border);
    background: var(--surface); overflow-x: auto;
  }
  .tab {
    padding: 7px 12px; cursor: pointer; font-size: 12px; font-weight: 500;
    color: var(--muted); border: none; background: transparent;
    border-bottom: 2px solid transparent; white-space: nowrap;
  }
  .tab.active { color: var(--text); border-bottom-color: var(--accent); }
  .badge {
    display: inline-block; min-width: 16px; padding: 0 5px; margin-left: 4px;
    border-radius: 999px; font-size: 10px; text-align: center;
    background: var(--accent-soft); color: var(--accent);
  }
  .badge.warn { background: rgba(251,191,36,0.18); color: var(--warn); }

  .main { flex: 1; overflow-y: auto; padding: 12px 14px 28px; }
  .toolbar { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; align-items: center; }
  input[type="text"], input[type="password"], input[type="number"], select, textarea {
    background: var(--surface-2); color: var(--text); border: 1px solid var(--border);
    border-radius: 7px; padding: 6px 10px; font-family: inherit; font-size: 12px;
    outline: none;
  }
  input:focus, select:focus, textarea:focus { border-color: var(--accent); }
  textarea { width: 100%; min-height: 92px; resize: vertical; font-family: var(--font); line-height: 1.5; }
  .grow { flex: 1; min-width: 140px; }
  .check-row {
    display: flex; align-items: center; gap: 7px; font-size: 12px; color: var(--text);
    cursor: pointer; padding: 4px 0;
  }

  .btn {
    padding: 6px 11px; border-radius: 7px; border: 1px solid var(--border);
    background: var(--surface-2); color: var(--text); cursor: pointer;
    font-size: 12px; font-weight: 500; white-space: nowrap;
  }
  .btn:hover { border-color: var(--accent); }
  .btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  .btn.ok { background: rgba(52,211,153,0.16); border-color: rgba(52,211,153,0.45); color: var(--ok); }
  .btn.danger { background: rgba(248,113,113,0.14); border-color: rgba(248,113,113,0.45); color: var(--danger); }
  .btn.sm { padding: 3px 8px; font-size: 11px; }
  .btn:disabled { opacity: 0.5; cursor: not-allowed; }

  .error-banner {
    background: rgba(248,113,113,0.14); border: 1px solid rgba(248,113,113,0.5);
    color: var(--text); border-radius: var(--radius); padding: 10px 12px;
    margin-bottom: 12px; font-size: 12px;
  }

  .card {
    background: var(--surface); border: 1px solid var(--border);
    border-radius: var(--radius); padding: 11px 13px; margin-bottom: 10px;
  }
  .card.conflict { border-color: rgba(251,191,36,0.55); }
  .card-head {
    display: flex; justify-content: space-between; align-items: flex-start; gap: 8px;
    margin-bottom: 6px;
  }
  .card-title { font-weight: 600; font-size: 13px; word-break: break-word; }
  .card-meta { display: flex; flex-wrap: wrap; gap: 5px; margin-bottom: 6px; font-size: 11px; color: var(--muted); }
  .tag {
    padding: 1px 6px; border-radius: 5px; background: var(--surface-2);
    border: 1px solid var(--border); font-size: 10.5px; color: var(--muted);
  }
  .tag.explicit, .tag.manual_ui { color: var(--ok); border-color: rgba(52,211,153,0.3); }
  .tag.auto { color: var(--accent); border-color: rgba(79,140,255,0.3); }
  .tag.pending_review { color: var(--warn); border-color: rgba(251,191,36,0.4); }
  .tag.superseded, .tag.archived { opacity: 0.7; }
  .card-body { white-space: pre-wrap; word-break: break-word; font-size: 12.5px; color: var(--text); }
  .card-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 9px; align-items: center; }

  .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; }
  .stat-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: 8px; margin-bottom: 12px; }
  .stat-box { background: var(--surface); border: 1px solid var(--border); border-radius: 9px; padding: 10px 12px; }
  .stat-num { font-size: 19px; font-weight: 700; }
  .stat-lbl { font-size: 11px; color: var(--muted); margin-top: 2px; }

  .form-row { margin-bottom: 10px; }
  .form-row label { display: block; font-size: 11.5px; color: var(--muted); margin-bottom: 4px; }
  .empty { text-align: center; padding: 28px 16px; color: var(--muted); font-size: 12.5px; }
  .toast {
    position: fixed; bottom: 14px; right: 14px; padding: 8px 14px; border-radius: 8px;
    background: #1f2937; color: #fff; font-size: 12px; border: 1px solid var(--border);
    box-shadow: 0 8px 24px rgba(0,0,0,0.35); opacity: 0; pointer-events: none; transition: opacity 0.2s; z-index: 99;
  }
  .toast.show { opacity: 1; }
  .mono { font-family: var(--mono); font-size: 11px; }
  .muted { color: var(--muted); }
  .conflict-box {
    margin-top: 8px; padding: 8px 10px; border-radius: 7px;
    background: rgba(251,191,36,0.08); border: 1px dashed rgba(251,191,36,0.45);
    font-size: 11.5px;
  }
  .modal-backdrop {
    position: fixed; inset: 0; background: rgba(0,0,0,0.55);
    display: none; align-items: center; justify-content: center; padding: 16px; z-index: 50;
  }
  .modal-backdrop.open { display: flex; }
  .modal {
    width: 100%; max-width: 560px; max-height: 88vh; overflow-y: auto;
    background: var(--surface); border: 1px solid var(--border);
    border-radius: 12px; padding: 16px;
  }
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
      <span id="modePill" class="pill accent" title="点击切换 2A 全自动 / 2B 先审后入">模式: 2A</span>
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
    <div class="card-head">
      <div class="card-title" id="modalTitle">编辑记忆卡片</div>
      <button class="btn sm" id="closeModalBtn">关闭</button>
    </div>
    <div class="form-row">
      <label>标题</label>
      <input type="text" id="editTitle" style="width:100%;" />
    </div>
    <div class="grid-2">
      <div class="form-row">
        <label>归属</label>
        <select id="editScope" style="width:100%;">
          <option value="global">全局 (global)</option>
          <option value="project">当前项目 (project)</option>
        </select>
      </div>
      <div class="form-row">
        <label>分类</label>
        <select id="editType" style="width:100%;">
          <option value="user">user (个人偏好/环境)</option>
          <option value="feedback">feedback (纠偏/习惯)</option>
          <option value="project">project (项目决策)</option>
          <option value="dead_end">dead_end (踩坑与解法)</option>
          <option value="reference">reference (外部入口)</option>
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
    <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:10px;">
      <button class="btn" id="cancelEditBtn">取消</button>
      <button class="btn primary" id="saveEditBtn">保存</button>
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
