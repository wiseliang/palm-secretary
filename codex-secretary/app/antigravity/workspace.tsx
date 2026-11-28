'use client';

import {
  Archive, ArrowLeft, ArrowRight, ArrowUp, ArrowsLeftRight, ChatCircleDots, Check, Clock, ClockCounterClockwise,
  CopySimple, DotsThree, FolderOpen, Gauge, List, MagnifyingGlass, Paperclip, PencilSimple,
  Plus, ShieldCheck, SlidersHorizontal, Sparkle, Stop, Warning, X,
} from '@phosphor-icons/react';
import { memo, useEffect, useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { downloadHref, exportHref, post, upload, type ConversationTest, type FailureCode, type FileItem, type Turn, type UploadProgress, type WorkspaceError } from './api';
import { AccountPanel, Dialog, FilesPanel, ProjectPanel, type LoginLink } from './panels';
import { useWorkspace } from './use-workspace';
import { ExportLink, ModelsPanel, SearchPanel, TasksPanel, UsagePanel, statusText } from './management';
import { HandoffPanel, type HandoffRecord, type HandoffTab, type ReviewSource } from '../handoff';
import { AttentionList, setTaskLocation, TaskScopeTabs } from '../attention';
import { antigravityLoginHref } from '../login-return';
import { composerKey, emptyDraft, useComposerDrafts } from './composer-drafts';

const suggestions = [
  { label: '整理资料', requiresFiles: true, text: '请总结我勾选的附件，把主要内容整理成一份 Markdown 摘要并保存到 outbox。' },
  { label: '写一份待办', requiresFiles: false, text: '请写一份三条以内的今日待办示例，保存为「今日待办.txt」并放入 outbox。' },
] as const;

type Panel = 'projects' | 'files' | 'account' | 'project' | 'chat' | 'tools' | 'tasks' | 'search' | 'models' | 'usage' | 'handoffs' | 'rename-project' | 'rename-chat';
type Notice = { text: string; error?: boolean };
const recoveryLinks: Partial<Record<FailureCode, { panel: Panel; label: string }>> = {
  authorization: { panel: 'account', label: '检查 Google 账号' },
  region: { panel: 'account', label: '打开对话测试' },
  quota: { panel: 'usage', label: '查看余额与配额' },
  model: { panel: 'models', label: '重新选择模型' },
  timeout: { panel: 'account', label: '打开对话测试' },
  connection: { panel: 'account', label: '打开对话测试' },
  upstream: { panel: 'account', label: '打开对话测试' },
  no_response: { panel: 'account', label: '打开对话测试' },
};

function NoticeLine({ notice }: { notice: Notice | null }) {
  return notice && (
    <div className="ag-notice" data-error={Boolean(notice.error)} role={notice.error ? 'alert' : 'status'}>
      {notice.error ? <Warning size={17} /> : <Check size={17} />}{notice.text}
    </div>
  );
}

function resultName(href: string | undefined, files: FileItem[]) {
  if (!href || !/^(?:\.\/)?outbox\//.test(href)) return;
  try {
    const name = decodeURIComponent(href.replace(/^(?:\.\/)?outbox\//, ''));
    return files.some((file) => file.name === name) ? name : undefined;
  } catch {
    return;
  }
}

const Reply = memo(function Reply({ text, projectId, files }: { text: string; projectId: string | null; files: FileItem[] }) {
  return (
    <div className="ag-markdown">
      <Markdown skipHtml remarkPlugins={[remarkGfm]} components={{
        a: ({ children, href }) => {
          const name = resultName(href, files);
          if (projectId && name) return <a href={downloadHref(projectId, name)} download={name}>{children}</a>;
          if (href && /^(?:\.\/)?outbox\//.test(href)) return <span>{children}</span>;
          return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
        },
        img: ({ alt, src }) => {
          const name = resultName(typeof src === 'string' ? src : undefined, files);
          if (projectId && name) return <a href={downloadHref(projectId, name)} download={name}>{alt || name}</a>;
          return alt ? <span>{alt}</span> : null;
        },
      }}>{text}</Markdown>
    </div>
  );
});

const TurnView = memo(function TurnView({ turn, projectId, files, onCancel, onRetry, onRecovery }: {
  turn: Turn; projectId: string | null; files: FileItem[]; onCancel: (id: string) => void;
  onRetry?: (turn: Turn) => void;
  onRecovery: (panel: Panel) => void;
}) {
  const [copied, setCopied] = useState(false);
  const nextStep = turn.needs_review ? { panel: 'tasks' as const, label: '先核对任务成果' }
    : turn.failure_code ? recoveryLinks[turn.failure_code] : undefined;
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <article id={`ag-turn-${turn.id}`} className="ag-turn" aria-label="一轮对话">
      <div className="ag-user-message"><p>{turn.prompt}</p></div>
      {(turn.reply || turn.status !== 'completed') && (
        <div className="ag-answer">
          <div className="ag-answer-mark" aria-hidden><Sparkle size={18} weight="fill" /></div>
          <div className="ag-answer-body">
            <div className="ag-answer-label"><strong>Antigravity</strong>
              {turn.status !== 'completed' && <span data-status={turn.status}>{statusText[turn.status]}</span>}
            </div>
            {turn.reply && <Reply text={turn.reply} projectId={projectId} files={files} />}
            {turn.details && turn.status !== 'completed' && <p className="ag-turn-detail">{turn.details}</p>}
            {(nextStep || onRetry && !turn.needs_review && ['interrupted', 'failed', 'stopped'].includes(turn.status)) &&
              <div className="ag-panel-actions">
                {nextStep && <button type="button" className="ag-link-button" onClick={() => onRecovery(nextStep.panel)}>{nextStep.label}</button>}
                {onRetry && !turn.needs_review && ['interrupted', 'failed', 'stopped'].includes(turn.status) &&
                  <button type="button" className="ag-link-button" onClick={() => onRetry(turn)}>带原内容和附件重试</button>}
              </div>}
            {turn.status === 'queued' && <button type="button" className="ag-link-button" onClick={() => onCancel(turn.id)}>取消排队</button>}
            {turn.reply && (
              <button type="button" className="ag-icon-button ag-copy" aria-label={copied ? '已复制' : '复制回复'}
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(turn.reply);
                    setCopied(true);
                  } catch {
                    setCopied(false);
                  }
                }}>{copied ? <Check size={17} /> : <CopySimple size={17} />}</button>
            )}
          </div>
        </div>
      )}
    </article>
  );
});

function EmptyConversation({ title, text, action, onAction, onDraft }: {
  title: string; text: string; action?: string; onAction?: () => void; onDraft?: (value: string, requiresFiles: boolean) => void;
}) {
  return (
    <div className="ag-empty">
      <div className="ag-empty-mark" aria-hidden><Sparkle size={29} weight="fill" /></div>
      <h2>{title}</h2>
      <p>{text}</p>
      {action && <button type="button" className="ag-button ag-primary" onClick={onAction}>{action}</button>}
      {onDraft && (
        <div className="ag-suggestions">
          {suggestions.map((suggestion) => (
            <button type="button" key={suggestion.label} onClick={() => onDraft(suggestion.text, suggestion.requiresFiles)}>
              {suggestion.label}<ArrowRight size={15} aria-hidden />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function messageFor(error: unknown) {
  return error instanceof Error ? error.message : '操作未完成，请重试。';
}

export default function Workspace() {
  const { data, fault, refresh, switching, isCurrent } = useWorkspace();
  const [panel, setPanel] = useState<Panel | null>(null);
  const [handoffTab, setHandoffTab] = useState<HandoffTab>('inbox');
  const [handoffTask, setHandoffTask] = useState<ReviewSource>();
  const [handoffRecord, setHandoffRecord] = useState<string>();
  const [taskScope, setTaskScope] = useState<'project' | 'attention'>('project');
  const [focusedTask, setFocusedTask] = useState<string>();
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const query = new URLSearchParams(window.location.search);
      const record = query.get('handoff');
      const task = query.get('attentionTask');
      if (record) {
        setHandoffRecord(record);
        setHandoffTab(query.get('handoffTab') === 'history' ? 'history' : 'inbox');
        setPanel('handoffs');
      } else if (task || query.get('tasks') === 'attention') {
        setFocusedTask(task || undefined);
        setTaskScope(task ? 'project' : 'attention');
        setPanel('tasks');
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const inFlight = useRef(false);
  const [filesTab, setFilesTab] = useState<'inbox' | 'outbox'>('inbox');
  const { drafts, updateDraft } = useComposerDrafts();
  const [loginLink, setLoginLink] = useState<LoginLink | null>(null);
  const [lastTest, setLastTest] = useState<{ scope: string; result: ConversationTest }>();
  const [uploadProgress, setUploadProgress] = useState<UploadProgress>();
  const uploadController = useRef<AbortController | null>(null);
  const shell = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const timeline = useRef<HTMLDivElement>(null);
  const panelTrigger = useRef<HTMLElement | null>(null);
  const followTail = useRef(true);
  const projectId = data?.projectId ?? null;
  const chatId = data?.chatId ?? null;
  const draftKey = projectId ? composerKey(projectId, chatId) : undefined;
  const currentDraft = draftKey ? drafts[draftKey] ?? emptyDraft : emptyDraft;
  const activeProject = data?.projects.find((item) => item.id === projectId);
  const selected = currentDraft.files;
  const availableNames = new Set(data?.inbox.map((item) => item.name));
  const missing = selected.filter((name) => !availableNames.has(name));
  const testScope = JSON.stringify([projectId, activeProject?.model]);
  const activeChat = data?.chats.find((item) => item.id === chatId);
  const archived = Boolean(activeProject?.archived || activeChat?.archived);
  const focusedTurn = data?.focusedTurn;
  const ready = data?.engine === 'ready';
  const draft = currentDraft.text;
  const currentJob = data?.active?.chat === chatId ? data?.active : null;

  useEffect(() => {
    const viewport = window.visualViewport;
    const element = shell.current;
    if (!viewport || !element) return;
    const resize = () => {
      if (window.matchMedia('(max-width: 759px)').matches && viewport.scale === 1) {
        element.style.setProperty('--ag-viewport', `${viewport.height}px`);
        element.dataset.compact = String(viewport.height < 500);
      } else {
        element.style.removeProperty('--ag-viewport');
        delete element.dataset.compact;
      }
    };
    resize();
    viewport.addEventListener('resize', resize);
    return () => viewport.removeEventListener('resize', resize);
  }, []);

  useEffect(() => {
    followTail.current = true;
  }, [chatId]);
  useEffect(() => {
    const pane = timeline.current;
    if (pane && !focusedTurn && followTail.current) pane.scrollTop = pane.scrollHeight;
  }, [data?.turns, chatId, data?.permission, focusedTurn]);
  useEffect(() => {
    if (!focusedTurn) return;
    const node = document.getElementById(`ag-turn-${focusedTurn}`);
    node?.scrollIntoView({ block: 'start' });
  }, [focusedTurn]);

  useEffect(() => {
    if (panel) return;
    const trigger = panelTrigger.current;
    panelTrigger.current = null;
    if (trigger?.isConnected && document.activeElement === document.body) trigger.focus({ preventScroll: true });
  }, [panel]);

  async function run(label: string, operation: () => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(label);
    setNotice(null);
    try {
      await operation();
    } catch (error) {
      if ((error as WorkspaceError)?.status === 401) await refresh();
      setNotice({ text: messageFor(error), error: true });
    } finally {
      inFlight.current = false;
      setPending(null);
    }
  }

  function openPanel(next: Panel, trigger?: HTMLElement) {
    if (next !== 'account' && next !== 'usage' && next !== 'projects' && next !== 'project' && next !== 'handoffs' && !isCurrent(projectId, chatId)) return;
    if (!panel) panelTrigger.current = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    if (next === 'handoffs') setHandoffRecord(undefined);
    if (next === 'tasks') setFocusedTask(undefined);
    setNotice(null);
    setPanel(next);
  }

  function closePanel() {
    setPanel(null);
    setTaskLocation();
  }

  function closeDialog() {
    if (panel === 'handoffs' && handoffTask) {
      setHandoffTask(undefined);
      setPanel('tasks');
    } else closePanel();
  }

  function changeTaskScope(next: 'project' | 'attention') {
    setFocusedTask(undefined);
    setTaskScope(next);
    setTaskLocation(next);
  }

  function showFiles(tab: 'inbox' | 'outbox', trigger?: HTMLElement) {
    setFilesTab(tab);
    openPanel('files', trigger);
  }

  async function openHandoff(record: HandoffRecord, prompt: string) {
    const chat = record.chat;
    if (!chat) throw new Error('接替对话还未创建，请刷新接替记录');
    updateDraft(composerKey(record.target.id, chat), (previous) => previous.text ? previous : { text: prompt, files: previous.files });
    closePanel();
    await refresh({ projectId: record.target.id, chatId: chat });
  }

  function setDraft(value: string) {
    if (draftKey && chatId) updateDraft(draftKey, (previous) => previous.text === value ? previous : { text: value, files: previous.files });
  }

  function chooseProject(id: string) {
    void refresh({ projectId: id, chatId: null });
  }

  function chooseChat(id: string, turnId?: string | null) {
    closePanel();
    void refresh({ projectId, chatId: id, turnId });
  }

  function toggleFile(name: string) {
    if (!projectId || !isCurrent(projectId, chatId)) return;
    updatePicks((current) => current.includes(name) ? current.filter((item) => item !== name) : [...current, name]);
  }

  function updatePicks(update: (current: string[]) => string[]) {
    if (draftKey) updateDraft(draftKey, (previous) => {
      const files = update(previous.files);
      return files.length === previous.files.length && files.every((name, index) => name === previous.files[index])
        ? previous : { text: previous.text, files };
    });
  }

  function addFiles(files: File[], resumeId?: string) {
    if (!projectId || activeProject?.archived || !isCurrent(projectId, chatId)) return;
    void run('upload', async () => {
      const controller = new AbortController();
      uploadController.current = controller;
      const added: string[] = [];
      try {
        for (const file of files) {
          const result = await upload(projectId, file, { signal: controller.signal, resumeId, onProgress: setUploadProgress });
          added.push(result.name);
        }
        setNotice({ text: added.length === 1 ? '附件已上传。' : `已上传 ${added.length} 个附件。` });
      } catch (error) {
        if (!controller.signal.aborted) throw error;
        setNotice({ text: '传输已停止。已保存的分片可在附件面板继续上传。' });
      } finally {
        uploadController.current = null;
        setUploadProgress(undefined);
        if (added.length) updatePicks((current) => Array.from(new Set([...current, ...added])));
        await refresh();
      }
    });
  }

  function cancelUpload(id: string) {
    if (!projectId || !isCurrent(projectId, chatId)) return;
    void run('upload-cancel', async () => {
      await post('uploads/cancel', { project: projectId, id });
      await refresh();
      setNotice({ text: '续传记录已取消。' });
    });
  }

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get('name') ?? '').trim();
    if (!name || (panel === 'chat' && !isCurrent(projectId, chatId))) return;
    void run('create', async () => {
      if (panel === 'project') {
        const result = await post<{ id: string }>('projects', { name });
        await refresh({ projectId: result.id, chatId: null });
      } else if (projectId) {
        const result = await post<{ id: string }>('chats', { project: projectId, title: name });
        if (!chatId && draftKey && selected.length) {
          updateDraft(composerKey(projectId, result.id), (previous) => ({
            text: previous.text, files: [...new Set([...previous.files, ...selected])],
          }));
          updateDraft(draftKey, (previous) => ({ text: previous.text, files: previous.files.filter((file) => !selected.includes(file)) }));
        }
        await refresh({ projectId, chatId: result.id });
      }
      setPanel(null);
    });
  }

  function updateProjectOrChat(kind: 'project' | 'chat', fields: { name?: string; title?: string; archived?: boolean }) {
    const id = kind === 'project' ? projectId : chatId;
    if (!id || !isCurrent(projectId, chatId)) return;
    void run('update', async () => {
      await post(kind === 'project' ? 'projects/update' : 'chats/update', { id, ...fields });
      await refresh();
      setPanel(null);
      setNotice({ text: '设置已保存。' });
    });
  }

  async function removeFile(kind: 'inbox' | 'outbox', name: string) {
    if (!projectId || !isCurrent(projectId, chatId)) return;
    await post('files/delete', { project: projectId, kind, name });
    if (kind === 'inbox') updatePicks((files) => files.filter((item) => item !== name));
    await refresh();
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!chatId || !draftKey || !draft.trim() || !ready || archived || focusedTurn || missing.length || !isCurrent(projectId, chatId)) return;
    void run('send', async () => {
      const requestId = currentDraft.requestId ?? crypto.randomUUID().replaceAll('-', '');
      updateDraft(draftKey, (previous) => previous === currentDraft ? { ...previous, requestId } : previous);
      const confirmation = await post<{ id: string }>('turns', { chat: chatId, text: draft, attachments: selected, requestId });
      if (confirmation?.id !== requestId) throw new Error('尚未收到发送确认，可再试一次。');
      updateDraft(draftKey, (previous) => previous.requestId === requestId ? emptyDraft : previous);
      followTail.current = true;
      await refresh();
    });
  }

  function retry(turn: Turn) {
    if (!chatId || !draftKey || !isCurrent(projectId, chatId) || turn.needs_review || pending) return;
    if (draft.trim() && draft !== turn.prompt) {
      setNotice({ text: '请先保存、发送或清空当前输入框的草稿，再恢复这条任务。', error: true });
      return;
    }
    const files = [...new Set(turn.attachments ?? [])];
    updateDraft(draftKey, (previous) =>
      previous.text === turn.prompt && previous.files.length === files.length &&
      previous.files.every((name, index) => name === files[index]) ? previous : { text: turn.prompt, files });
    setNotice({ text: '原任务已填入，确认内容和附件后发送。' });
    if (focusedTurn) void refresh({ projectId, chatId });
    else composer.current?.focus();
  }

  function cancel(turn: string) {
    if (!isCurrent(projectId, chatId)) return;
    void run('cancel', async () => {
      await post('cancel', { turn });
      await refresh();
    });
  }

  function authorize(value: string) {
    if (!loginLink) return;
    void run('account', async () => {
      const code = /^https?:\/\//.test(value) ? new URL(value).searchParams.get('code') : value;
      if (!code) throw new Error('请粘贴 Google 显示的授权码。');
      try {
        await post('engine/authorize', { token: loginLink.token, code });
        setPanel(null);
        setNotice({ text: 'Google 账号已连接。' });
      } finally {
        setLoginLink(null);
        await refresh();
      }
    });
  }

  const signedOut = fault?.status === 401;
  const showWorkspace = Boolean(data && !signedOut);
  const navPanel = panel === 'tasks' || panel === 'files' || panel === 'handoffs' ? panel : null;
  const accountLabel = ready ? '账号已连接' : data?.engine === 'authorizing' ? '授权中' : data?.engine === 'unknown' ? '待检查连接' : '等待授权';

  return (
    <div className="ag-shell" data-workspace={showWorkspace} ref={shell}>
      <a className="ag-skip" href="#ag-conversation">跳到对话</a>
      <header className="ag-header">
        <div className="ag-brand"><span className="ag-brand-mark"><Sparkle size={19} weight="fill" /></span><strong>Antigravity</strong></div>
        <Link className="ag-back" href="/" aria-label="返回掌心助理"><ArrowLeft size={17} aria-hidden /><span>掌心助理</span></Link>
        {showWorkspace && <button type="button" className="ag-quota-button" aria-haspopup="dialog" onClick={() => openPanel('usage')}><Gauge size={17} aria-hidden />余额</button>}
        {showWorkspace && <button type="button" className="ag-account-button" aria-haspopup="dialog" onClick={() => openPanel('account')}>
          <i className="ag-dot" data-ready={ready} aria-hidden />{accountLabel}
        </button>}
      </header>
      {showWorkspace && <nav className="ag-nav" aria-label="Antigravity 工作区导航">
        <button type="button" aria-current={navPanel === null ? 'page' : undefined} onClick={closePanel}><ChatCircleDots size={18} aria-hidden />对话</button>
        <button type="button" aria-haspopup="dialog" data-active={navPanel === 'tasks'} disabled={!projectId || switching} onClick={(event) => openPanel('tasks', event.currentTarget)}><ClockCounterClockwise size={18} aria-hidden />任务</button>
        <button type="button" aria-label="打开文件" aria-haspopup="dialog" data-active={navPanel === 'files'} disabled={!projectId || switching} onClick={(event) => showFiles('outbox', event.currentTarget)}><FolderOpen size={18} aria-hidden />文件</button>
        <button type="button" aria-haspopup="dialog" data-active={navPanel === 'handoffs'} onClick={(event) => { setHandoffTask(undefined); setHandoffTab('inbox'); openPanel('handoffs', event.currentTarget); }}><ArrowsLeftRight size={18} aria-hidden />接替</button>
      </nav>}
      {!data || signedOut ? (
        <main className="ag-gate" id="ag-conversation">
          {signedOut ? <EmptyConversation title="登录掌心助理" text="使用已有的掌心助理账号进入 Antigravity。" /> :
            fault ? <EmptyConversation title="暂时无法连接" text={fault.message} action="重试" onAction={() => void refresh()} /> :
            <p className="ag-loading" role="status">正在打开工作区…</p>}
          {signedOut && <Link className="ag-button ag-primary" href={antigravityLoginHref(window.location)}>前往掌心助理登录</Link>}
        </main>
      ) : (
        <div className="ag-layout">
          <aside className="ag-sidebar" aria-label="项目和对话"><ProjectPanel data={data} onProject={chooseProject} onChat={chooseChat} onCreate={(target) => openPanel(target)} /></aside>
          <main id="ag-conversation" className="ag-conversation">
            <div className="ag-context">
              <button type="button" className="ag-icon-button ag-mobile-projects" aria-label="打开项目和对话" onClick={() => openPanel('projects')}><List size={23} /></button>
              <div className="ag-context-title" aria-live="polite">
                <span>{switching ? '正在切换项目或对话…' : activeProject?.name ?? '工作区'}</span>
                <h1 title={activeChat?.title}>{activeChat?.title ?? '对话'}</h1>
              </div>
              <div className="ag-context-actions">
                {(data.active || data.queued > 0) && <span className="ag-queue" role="status" title="服务器同时运行一个任务"><Clock size={16} />{data.queued ? `${data.queued} 排队` : '执行中'}</span>}
                <button type="button" className="ag-icon-button" aria-label="项目工具" disabled={!projectId || switching} onClick={() => openPanel('tools')}><DotsThree size={25} weight="bold" /></button>
                <button type="button" className="ag-icon-button" aria-label="新建对话" disabled={!projectId || switching || !!activeProject?.archived} onClick={() => openPanel('chat')}><Plus size={22} /></button>
              </div>
            </div>
            <div className="ag-timeline" ref={timeline} onScroll={() => {
              const pane = timeline.current;
              if (pane) followTail.current = pane.scrollHeight - pane.clientHeight - pane.scrollTop < 100;
            }}>
              <div className="ag-timeline-inner">
                {data.turns.length ? data.turns.map((turn) => <TurnView key={turn.id} turn={turn} projectId={projectId} files={data.outbox}
                  onCancel={cancel} onRecovery={openPanel} onRetry={archived ? undefined : retry} />) :
                  data.engine === 'unknown' ? <EmptyConversation title="检查 Antigravity 连接" text="目前无法确认 Google 登录状态。" action="查看对话状态" onAction={() => openPanel('account')} /> :
                  !ready ? <EmptyConversation title="连接你的 Antigravity" text="用自己的 Google 账号授权一次，之后可以在手机上直接发任务。" action="连接 Google 账号" onAction={() => openPanel('account')} /> :
                  !projectId ? <EmptyConversation title="新建一个项目" text="在项目里保存对话、附件和生成的文件。" action="新建项目" onAction={() => openPanel('project')} /> :
                  !chatId ? <EmptyConversation title="开始一段对话" text="新建对话，继续处理这个项目里的文件和任务。" action="新建对话" onAction={() => openPanel('chat')} /> :
                  <EmptyConversation title="今天想处理什么？" text="可以直接描述任务，也可以带上项目里的附件。" onDraft={(value, requiresFiles) => {
                    if (!isCurrent(projectId, chatId)) return;
                    setDraft(value);
                    if (requiresFiles && !selected.length) showFiles('inbox');
                    else composer.current?.focus();
                  }} />}
              </div>
            </div>
            <div className="ag-footer">
              <div className="ag-footer-inner">
                <NoticeLine notice={panel ? null : notice ?? (fault ? { text: fault.message, error: true } : null)} />
                {!!focusedTurn && <button type="button" className="ag-button" onClick={() => void refresh({ projectId, chatId })}>回到最新消息</button>}
                {!panel && !switching && !!data.reviewCount && !focusedTurn && <button type="button" className="ag-button ag-review-open" onClick={() => openPanel('tasks')}>有 {data.reviewCount} 个中断任务待核对</button>}
                {archived && <p className="ag-muted ag-archive-note">此范围已归档，可在「项目工具」中恢复。</p>}
                {switching && fault && <button type="button" className="ag-button" onClick={() => void refresh()}>重试切换</button>}
                {!switching && !!data.permission && !!currentJob && (
                  <section className="ag-approval" aria-label="操作审批">
                    <div><ShieldCheck size={20} /><strong>操作审批</strong></div>
                    <p tabIndex={0} aria-label="审批详情">{data.permission.title}</p>
                    <div className="ag-panel-actions">
                      {data.permission.options.map((option) => (
                        <button type="button" key={option.id} className={`ag-button ${option.kind === 'allow_once' ? 'ag-primary' : ''}`} disabled={Boolean(pending)}
                          onClick={() => void run('approve', async () => {
                            if (!isCurrent(projectId, chatId)) return;
                            await post('permissions', { turn: currentJob.id, permission: data.permission?.id, option: option.id });
                            await refresh();
                          })}>{option.kind === 'allow_once' ? '仅本次允许' : '拒绝'}</button>
                      ))}
                    </div>
                  </section>
                )}
                {chatId && !archived && !focusedTurn && <form className="ag-composer" onSubmit={submit}>
                  {!!missing.length && <p className="ag-missing" role="status">原附件已找不到。发送前请移除标记的附件，或重新上传同名文件。</p>}
                  {!!selected.length && <div className="ag-attachments" aria-label="已选附件">
                    {selected.map((name) => <button type="button" className="ag-attachment" key={name} onClick={() => toggleFile(name)}
                      data-missing={!availableNames.has(name)} aria-label={`移除附件 ${name}`}>
                      <Paperclip size={15} /><span>{!availableNames.has(name) ? '缺失 · ' : ''}{name}</span><X size={14} /></button>)}
                  </div>}
                  <textarea ref={composer} aria-label="任务内容" rows={2} maxLength={50000} disabled={switching} value={draft} onChange={(event) => setDraft(event.currentTarget.value)}
                    placeholder={ready ? '给 Antigravity 发任务…' : '连接 Google 账号后发任务'} onKeyDown={(event) => {
                      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) event.currentTarget.form?.requestSubmit();
                    }} />
                  <div className="ag-composer-actions">
                    <button type="button" className="ag-icon-button" aria-label="添加附件" disabled={switching} onClick={() => showFiles('inbox')}><Paperclip size={22} /></button>
                    <button type="button" className="ag-icon-button" aria-label="切换模型" disabled={switching || !ready} onClick={() => openPanel('models')}><SlidersHorizontal size={20} /></button>
                    <span className="ag-composer-spacer" />
                    {currentJob && <button type="button" className="ag-button ag-stop" onClick={() => cancel(currentJob.id)} disabled={switching || Boolean(pending)}><Stop size={15} weight="fill" />停止</button>}
                    <button type="submit" className="ag-button ag-primary ag-send" disabled={!ready || switching || !draft.trim() || Boolean(pending) || Boolean(missing.length)}>
                      <ArrowUp size={18} />{data.active || data.conversationChecking ? '加入队列' : '发送任务'}
                    </button>
                  </div>
                </form>}
              </div>
            </div>
          </main>
        </div>
      )}
      {panel && data && !signedOut && (
        <Dialog key={panel} title={
          panel === 'files' ? '项目文件' : panel === 'projects' ? '项目和对话' : panel === 'account' ? 'Google 账号' : panel === 'usage' ? '余额与配额' : panel === 'tasks' ? '任务中心' : panel === 'search' ? '搜索项目' : panel === 'models' ? '模型设置' : panel === 'tools' ? '项目工具' : panel === 'handoffs' ? (handoffTask ? '任务复核' : '项目接替') : panel === 'rename-project' ? '重命名项目' : panel === 'rename-chat' ? '重命名对话' : panel === 'project' ? '新建项目' : '新建对话'
        } wide={panel === 'files' || panel === 'tasks' || panel === 'search' || panel === 'usage' || panel === 'handoffs'} onClose={closeDialog}>
          {panel === 'projects' && <ProjectPanel data={data} onProject={chooseProject} onChat={chooseChat} onCreate={(target) => openPanel(target)} />}
          {panel === 'files' && projectId && !switching && <FilesPanel projectId={projectId} files={data[filesTab]} tab={filesTab} selected={selected}
            uploading={pending === 'upload'} uploads={data.uploads ?? []} progress={uploadProgress}
            onPause={() => uploadController.current?.abort()} onCancelUpload={cancelUpload}
            onTab={setFilesTab} onPick={toggleFile} onUpload={addFiles} onDone={() => setPanel(null)} readOnly={!!activeProject?.archived} onDelete={removeFile} />}
          {panel === 'account' && <AccountPanel engine={data.engine} link={loginLink} busy={Boolean(pending)}
            onQuota={() => openPanel('usage')} onModels={projectId && !activeProject?.archived ? () => openPanel('models') : undefined}
            testing={pending === 'test' || Boolean(data.conversationChecking)} test={lastTest?.scope === testScope ? lastTest.result : undefined}
            onTest={() => void run('test', async () => {
              const result = await post<ConversationTest>('engine/test-conversation', { project: projectId });
              setLastTest({ scope: testScope, result });
              await refresh();
            })}
            onCheck={() => void run('account', async () => { await post('engine/check', {}); await refresh(); })}
            onGenerate={() => void run('account', async () => {
              const result = await post<LoginLink | { already: true }>('engine/login', {});
              if ('url' in result && new URL(result.url).origin === 'https://accounts.google.com') setLoginLink(result);
              await refresh();
            })}
            onAuthorize={authorize} onCopy={(text) => void run('copy', async () => {
              await navigator.clipboard.writeText(text);
              setNotice({ text: '授权链接已复制。' });
            })} />}
          {panel === 'tasks' && <>
            <TaskScopeTabs scope={taskScope} onChange={changeTaskScope}>
              {focusedTask && <button type="button" className="ag-link-button" onClick={() => changeTaskScope('project')}>查看此项目全部任务</button>}
            </TaskScopeTabs>
            {taskScope === 'attention' ? <AttentionList /> : projectId ?
              <TasksPanel key={projectId + ':' + (focusedTask ?? '')} projectId={projectId} focus={focusedTask} readOnly={!!activeProject?.archived}
                onOpen={chooseChat} onRefresh={() => void refresh()} onCrossReview={(task, tab) => {
                  setHandoffTask({ id: task.id, title: task.title, outputs: task.results.map((name) => 'outbox/' + name) });
                  setHandoffTab(tab);
                  openPanel('handoffs');
                }} />
              : <p className="ag-muted">还没有项目任务。</p>}
          </>}
          {panel === 'search' && projectId && <SearchPanel key={projectId} projectId={projectId} onOpen={chooseChat} />}
          {panel === 'models' && projectId && !activeProject?.archived && <ModelsPanel key={projectId} projectId={projectId} selected={activeProject?.model} onChange={() => void refresh()} />}
          {panel === 'usage' && <UsagePanel />}
          {panel === 'handoffs' && <HandoffPanel engine="antigravity" project={projectId} readOnly={!!activeProject?.archived}
            initial={handoffTab} initialRecord={handoffRecord} reviewTask={handoffTask} onUse={openHandoff} />}
          {panel === 'tools' && <div className="ag-tool-list">
            <button type="button" className="ag-button" disabled={!!activeProject?.archived} onClick={() => { setHandoffTask(undefined); setHandoffTab('send'); openPanel('handoffs'); }}><ArrowsLeftRight size={18} aria-hidden />转交给掌心助理</button>
            <button type="button" className="ag-button" onClick={() => openPanel('tasks')}><ClockCounterClockwise size={18} aria-hidden />任务中心</button>
            <button type="button" className="ag-button" onClick={() => openPanel('search')}><MagnifyingGlass size={18} aria-hidden />搜索项目</button>
            <button type="button" className="ag-button" disabled={!ready || !!activeProject?.archived} onClick={() => openPanel('models')}><SlidersHorizontal size={18} aria-hidden />模型设置</button>
            {chatId && <ExportLink href={exportHref(chatId)} />}
            <button type="button" className="ag-button" onClick={() => openPanel('rename-project')}><PencilSimple size={18} aria-hidden />重命名项目</button>
            <button type="button" className="ag-button" disabled={Boolean(pending)} onClick={() => updateProjectOrChat('project', { archived: !activeProject?.archived })}><Archive size={18} aria-hidden />{activeProject?.archived ? '恢复项目' : '归档项目'}</button>
            {chatId && !activeProject?.archived && <>
              <button type="button" className="ag-button" onClick={() => openPanel('rename-chat')}><PencilSimple size={18} aria-hidden />重命名对话</button>
              <button type="button" className="ag-button" disabled={Boolean(pending)} onClick={() => updateProjectOrChat('chat', { archived: !activeChat?.archived })}><Archive size={18} aria-hidden />{activeChat?.archived ? '恢复对话' : '归档对话'}</button>
            </>}
          </div>}
          {(panel === 'rename-project' || panel === 'rename-chat') && <form className="ag-form" onSubmit={(event) => {
            event.preventDefault();
            const value = String(new FormData(event.currentTarget).get('name') ?? '').trim();
            if (!value) return;
            if (panel === 'rename-project') updateProjectOrChat('project', { name: value });
            else updateProjectOrChat('chat', { title: value });
          }}>
            <label htmlFor="ag-rename">名称</label>
            <input id="ag-rename" name="name" className="ag-input" maxLength={panel === 'rename-project' ? 50 : 80} required defaultValue={panel === 'rename-project' ? activeProject?.name : activeChat?.title} />
            <button className="ag-button ag-primary" disabled={pending === 'update'}>保存名称</button>
          </form>}
          {(panel === 'project' || panel === 'chat') && <form className="ag-form" onSubmit={create}>
            <label htmlFor="ag-create-name">{panel === 'project' ? '项目名称' : '对话名称'}</label>
            <input className="ag-input" type="text" id="ag-create-name" name="name" maxLength={panel === 'project' ? 50 : 80} required />
            <button className="ag-button ag-primary" disabled={pending === 'create'}>{pending === 'create' ? '正在创建…' : '创建'}</button>
          </form>}
          <NoticeLine notice={notice} />
        </Dialog>
      )}
    </div>
  );
}
