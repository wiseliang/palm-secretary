'use client';

import {
  ArrowClockwise, ArrowSquareOut, ChatCircleDots, CopySimple, DownloadSimple, FileText,
  FolderOpen, Paperclip, Plus, X,
} from '@phosphor-icons/react';
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { MAX_UPLOAD_BYTES, canPreview, downloadHref, getCliVersion, post, previewHref, type CliJob, type CliVersion,
  type ConversationTest, type Engine, type FileItem, type PendingUpload, type Snapshot, type UploadProgress } from './api';

export function Dialog({ title, wide, onClose, children }: {
  title: string; wide?: boolean; onClose: () => void; children: ReactNode;
}) {
  const heading = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  return (
    <dialog className="ag-dialog" data-wide={wide} ref={dialog} aria-labelledby={heading}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="ag-dialog-inner">
        <header className="ag-dialog-header">
          <h2 id={heading}>{title}</h2>
          <button type="button" className="ag-icon-button" aria-label="关闭" onClick={onClose}><X size={20} /></button>
        </header>
        {children}
      </div>
    </dialog>
  );
}

type ProjectPanelProps = {
  data: Snapshot;
  onProject: (id: string) => void;
  onChat: (id: string) => void;
  onCreate: (target: 'project' | 'chat') => void;
};

export function ProjectPanel({ data, onProject, onChat, onCreate }: ProjectPanelProps) {
  const projectSelect = useId();
  return (
    <div className="ag-project-panel">
      <div className="ag-panel-label">
        <label htmlFor={projectSelect}>项目</label>
        <button type="button" className="ag-icon-button" aria-label="新建项目" onClick={() => onCreate('project')}><Plus size={19} /></button>
      </div>
      <div className="ag-project-picker">
        <FolderOpen size={19} aria-hidden />
        <select id={projectSelect} value={data.projectId ?? ''} disabled={!data.projects.length}
          onChange={(event) => onProject(event.currentTarget.value)}>
          {!data.projectId && <option value="">{data.projects.length ? '请选择项目' : '还没有项目'}</option>}
          {data.projects.map((project) => <option value={project.id} key={project.id}>{project.name}{project.archived ? '（已归档）' : ''}</option>)}
        </select>
      </div>
      <div className="ag-panel-label ag-chat-label">
        <span>对话</span>
        <button type="button" className="ag-icon-button" disabled={!data.projectId || !!data.projects.find((project) => project.id === data.projectId)?.archived} aria-label="新建对话"
          onClick={() => onCreate('chat')}><Plus size={19} /></button>
      </div>
      {data.chats.length ? (
        <ul className="ag-thread-list" aria-label="项目对话">
          {data.chats.map((chat) => (
            <li key={chat.id}>
              <button type="button" className="ag-thread" aria-current={data.chatId === chat.id ? 'true' : undefined} title={chat.title}
                onClick={() => onChat(chat.id)}>
                <ChatCircleDots size={19} aria-hidden />
                <span>{chat.title}{chat.archived ? '（已归档）' : ''}</span>
                {data.active?.chat === chat.id && <i className="ag-dot" aria-label="正在运行" />}
              </button>
            </li>
          ))}
        </ul>
      ) : <p className="ag-muted ag-panel-empty">{data.projectId ? '还没有对话' : '先新建一个项目'}</p>}
    </div>
  );
}

function readableSize(size: number) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 ** 2) return `${(size / 1024).toFixed(1)} KiB`;
  return `${(size / 1024 ** 2).toFixed(1)} MiB`;
}

function CliUpdatePanel({ disabled }: { disabled: boolean }) {
  const [version, setVersion] = useState<CliVersion>();
  const [pending, setPending] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState('');
  const updating = version?.job.state === 'running';

  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      try {
        const result = await getCliVersion(false, abort.signal);
        if (abort.signal.aborted) return;
        setVersion(result);
        setError('');
        if (result.job.state !== 'running') return;
      } catch (failure) {
        if (abort.signal.aborted) return;
        setError(failure instanceof Error ? failure.message : '暂时无法读取 CLI 更新状态。');
        if (!updating) return;
      }
      timer = setTimeout(() => void check(), 2500);
    }
    timer = setTimeout(() => void check(), updating ? 1500 : 0);
    return () => { abort.abort(); clearTimeout(timer); };
  }, [updating]);

  async function refresh() {
    setPending(true);
    setError('');
    setConfirm(false);
    try {
      setVersion(await getCliVersion(true));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '暂时无法检查 CLI 更新。');
    } finally {
      setPending(false);
    }
  }

  async function update() {
    if (!version?.latestVersion) return;
    setPending(true);
    setError('');
    try {
      const job = await post<CliJob>('cli/update', { version: version.latestVersion });
      setVersion({ ...version, job });
      setConfirm(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '暂时无法启动 CLI 更新。');
    } finally {
      setPending(false);
    }
  }

  return <section className="ag-conversation-test" aria-label="Antigravity CLI 更新">
    <h3>Antigravity CLI</h3>
    <p className="ag-muted">
      {version?.installedVersion ? `当前版本 ${version.installedVersion}` : error || version?.error ? '当前版本暂不可用' : '正在读取当前版本'}
      {version?.latestVersion && <>　官方版本 {version.latestVersion}</>}
    </p>
    {version?.job.state === 'running' && <p role="status">正在下载并验证更新，完成后即可继续发任务。</p>}
    {(error || version?.error || version?.job.message) && <p role="status">{error || version?.error || version?.job.message}</p>}
    {version && !version.enabled && <p className="ag-muted">此部署尚未启用网页更新。</p>}
    {confirm && <p>更新到 {version?.latestVersion}？验证通过后，新任务将使用新版本。</p>}
    <div className="ag-panel-actions">
      {!confirm ? <>
        <button type="button" className="ag-button" onClick={() => void refresh()} disabled={pending || updating || (!version && !error)}><ArrowClockwise size={18} />检查更新</button>
        {version?.enabled && version.updateAvailable && <button type="button" className="ag-button ag-primary"
          onClick={() => setConfirm(true)} disabled={disabled || pending || updating}>更新 CLI</button>}
      </> : <>
        <button type="button" className="ag-button" onClick={() => setConfirm(false)} disabled={pending}>取消</button>
        <button type="button" className="ag-button ag-primary" onClick={() => void update()}
          disabled={disabled || pending || updating || !version?.updateAvailable}>{pending ? '正在提交…' : '确认更新'}</button>
      </>}
    </div>
  </section>;
}

export function FilesPanel({ projectId, files, tab, selected, uploading, uploads, progress, onPause, onCancelUpload, onTab, onPick, onUpload, onDone, readOnly, onDelete }: {
  projectId: string; files: FileItem[]; tab: 'inbox' | 'outbox'; selected: string[]; uploading: boolean;
  uploads: PendingUpload[]; progress?: UploadProgress; onPause: () => void; onCancelUpload: (id: string) => void;
  onTab: (tab: 'inbox' | 'outbox') => void; onPick: (name: string) => void; onUpload: (files: File[], resumeId?: string) => void; onDone: () => void; readOnly: boolean;
  onDelete: (kind: 'inbox' | 'outbox', name: string) => Promise<void>;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const selectedResume = useRef<string | undefined>(undefined);
  const [deletion, setDeletion] = useState<string | null>(null);
  const [fileError, setFileError] = useState('');
  const [deleting, setDeleting] = useState(false);
  function pickFiles(resumeId?: string) {
    selectedResume.current = resumeId;
    fileInput.current?.click();
  }
  async function remove() {
    if (!deletion || deleting) return;
    setDeleting(true);
    setFileError('');
    try {
      await onDelete(tab, deletion);
      setDeletion(null);
    } catch (error) {
      setFileError(error instanceof Error ? error.message : '文件删除失败。');
    } finally {
      setDeleting(false);
    }
  }
  return (
    <div className="ag-files-panel">
      <div className="ag-segment" aria-label="文件类型">
        <button type="button" aria-pressed={tab === 'inbox'} onClick={() => { setDeletion(null); setFileError(''); onTab('inbox'); }}>附件</button>
        <button type="button" aria-pressed={tab === 'outbox'} onClick={() => { setDeletion(null); setFileError(''); onTab('outbox'); }}>成果</button>
      </div>
      {tab === 'inbox' && (
        <div className="ag-file-toolbar">
          <button type="button" className="ag-button" onClick={() => pickFiles()} disabled={uploading || readOnly}>
            <Paperclip size={18} />{uploading ? '正在上传…' : '上传附件'}
          </button>
          <small className="ag-muted">单个文件最多 {MAX_UPLOAD_BYTES / 1024 ** 2} MiB</small>
          <input type="file" hidden multiple ref={fileInput} onChange={(event) => {
            const input = event.currentTarget;
            const picked = Array.from(input.files ?? []);
            input.value = '';
            const resume = selectedResume.current;
            selectedResume.current = undefined;
            if (picked.length) onUpload(resume ? picked.slice(0, 1) : picked, resume);
          }} />
        </div>
      )}
      {tab === 'inbox' && progress && <div className="ag-upload-status">
        <div role="status"><strong>{progress.name}</strong><span className="ag-muted">
          {progress.preparing ? '正在校验文件' : progress.received === progress.size ? '正在保存' : `${readableSize(progress.received)} / ${readableSize(progress.size)}`}
        </span></div>
        <progress aria-label="当前附件上传进度" max={progress.size} value={progress.preparing ? undefined : progress.received} />
        <button type="button" className="ag-button" onClick={onPause}>停止传输</button>
      </div>}
      {tab === 'inbox' && !uploading && uploads.length > 0 && <section className="ag-pending-uploads" aria-label="可继续上传">
        <div><h3>可继续上传</h3><p className="ag-muted">重新选择原文件即可继续，分片保留 24 小时。</p></div>
        {uploads.map((item) => <div key={item.id} className="ag-upload-status">
          <div><strong>{item.name}</strong><span className="ag-muted">{readableSize(item.received)} / {readableSize(item.size)}</span></div>
          <progress aria-label={`${item.name} 已上传进度`} max={item.size} value={item.received} />
          <div className="ag-panel-actions">
            <button type="button" className="ag-button" onClick={() => pickFiles(item.id)} disabled={readOnly}>继续上传</button>
            <button type="button" className="ag-link-button" onClick={() => onCancelUpload(item.id)}>取消续传</button>
          </div>
        </div>)}
      </section>}
      {files.length ? (
        <ul className="ag-files-list">
          {files.map((file) => (
            <li key={file.name}>
              {tab === 'inbox' ? (
                <label className="ag-file-row">
                  <FileText size={22} aria-hidden />
                  <span><strong>{file.name}</strong><small>{readableSize(file.size)}</small></span>
                  <input type="checkbox" disabled={readOnly} checked={selected.includes(file.name)} onChange={() => onPick(file.name)} />
                </label>
              ) : (
                <a className="ag-file-row" href={downloadHref(projectId, file.name)} download={file.name}>
                  <FileText size={22} aria-hidden />
                  <span><strong>{file.name}</strong><small>{readableSize(file.size)}</small></span>
                  <DownloadSimple size={21} aria-hidden />
                </a>
              )}
              <div className="ag-file-actions">
                {canPreview(file.name) && <a href={previewHref(projectId, tab, file.name)} target="_blank" rel="noopener noreferrer">预览</a>}
                {!readOnly && <button type="button" disabled={deleting} onClick={() => { setDeletion(file.name); setFileError(''); }}>删除</button>}
              </div>
            </li>
          ))}
        </ul>
      ) : <p className="ag-panel-empty ag-muted">{tab === 'inbox' ? '还没有附件' : '生成的文件会出现在这里'}</p>}
      {deletion && <div className="ag-review">
        <p>删除「{deletion}」？</p>
        <div className="ag-panel-actions">
          <button type="button" className="ag-button" disabled={deleting} onClick={() => void remove()}>确认删除</button>
          <button type="button" className="ag-button" disabled={deleting} onClick={() => { setDeletion(null); setFileError(''); }}>取消</button>
        </div>
        {fileError && <p className="ag-notice" data-error="true" role="alert">{fileError}</p>}
      </div>}
      {tab === 'inbox' && (
        <div className="ag-panel-footer">
          <span className="ag-muted" role="status">{selected.length ? `已选 ${selected.length} 个附件` : '请选择本次需要的附件'}</span>
          <button type="button" className="ag-button ag-primary" onClick={onDone}>完成选择</button>
        </div>
      )}
    </div>
  );
}

export type LoginLink = { url: string; token: string };

export function AccountPanel({ engine, link, busy, testing, test, onTest, onCheck, onGenerate, onAuthorize, onCopy, onQuota, onModels }: {
  engine: Engine; link: LoginLink | null; busy: boolean; testing: boolean; test?: ConversationTest;
  onTest: () => void; onCheck: () => void; onGenerate: () => void; onAuthorize: (code: string) => void; onCopy: (text: string) => void;
  onQuota: () => void; onModels?: () => void;
}) {
  const ready = engine === 'ready';
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const code = String(new FormData(form).get('code') ?? '').trim();
    if (code) {
      form.reset();
      onAuthorize(code);
    }
  }
  return (
    <div className="ag-account-panel">
      <p className="ag-muted">{ready ? 'Google 账号已连接。可测试当前模型是否能正常回复。' : engine === 'unknown' ?
        '登录状态待确认。先点「检查登录」。' : '首次授权请在能访问 Google 的设备上完成。以后可在手机上直接发任务。'}</p>
      <div className="ag-panel-actions">
        {!ready && <button className="ag-button ag-primary" type="button" onClick={onGenerate} disabled={busy}>
          {link ? '重新获取授权链接' : '生成 Google 授权链接'}
        </button>}
        <button className="ag-button" type="button" onClick={onCheck} disabled={busy}><ArrowClockwise size={18} />检查登录</button>
      </div>
      {(ready || test) && <section className="ag-conversation-test" aria-label="对话状态">
        <h3>对话状态</h3>
        <p className="ag-muted">测试使用当前项目的模型，发送一条简短消息并计入模型用量。</p>
        {test && <div role="status" className="ag-test-result" data-ok={test.ok}>
          <strong>{test.ok ? '对话可用' : '测试未通过'}</strong>
          <p>{test.message}</p>
          <p className="ag-muted">{test.model && <>{test.model} · </>}{new Date(test.checkedAt * 1000).toLocaleString('zh-CN')}</p>
          {test.code === 'quota' && <button type="button" className="ag-link-button" onClick={onQuota}>查看余额与配额</button>}
          {test.code === 'model' && onModels && <button type="button" className="ag-link-button" onClick={onModels}>重新选择模型</button>}
        </div>}
        {ready && <button type="button" className="ag-button ag-primary" onClick={onTest} disabled={busy || testing}>
          {testing ? '正在测试…' : '测试对话'}</button>}
      </section>}
      {!!link && !ready && (
        <>
          <div className="ag-panel-actions ag-oauth-link">
            <a className="ag-button" href={link.url} target="_blank" rel="noopener noreferrer"><ArrowSquareOut size={18} />打开 Google 授权</a>
            <button className="ag-icon-button" type="button" aria-label="复制 Google 授权链接" onClick={() => onCopy(link.url)}><CopySimple size={20} /></button>
          </div>
          <form onSubmit={submit} className="ag-form">
            <label htmlFor="ag-oauth-code">Google 授权码</label>
            <input className="ag-input" id="ag-oauth-code" name="code" type="password" autoComplete="off"
              spellCheck={false} placeholder="粘贴授权码或授权后的完整地址" required />
            <button className="ag-button ag-primary" disabled={busy}>{busy ? '正在处理…' : '完成授权'}</button>
          </form>
        </>
      )}
      <CliUpdatePanel disabled={busy || testing} />
    </div>
  );
}
