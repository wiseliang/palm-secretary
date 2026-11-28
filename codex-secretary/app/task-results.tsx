'use client';

import { DownloadSimple, Eye, FileText } from '@phosphor-icons/react';
import type { HandoffTab } from './handoff';

export type TaskResultFile = { path: string; name: string; download: string; preview?: string };

export function TaskResultsCard({ files, verification, reviewLabel, readOnly, onReview }: {
  files: TaskResultFile[];
  verification?: { passed: number; failed: number };
  reviewLabel: string;
  readOnly?: boolean;
  onReview: (tab: Extract<HandoffTab, 'send' | 'history'>) => void;
}) {
  return <section className="task-results" aria-label="任务成果">
    <header>
      <h3>任务成果</h3>
      {!!files.length && <span>{files.length} 个文件</span>}
    </header>
    {files.length ? <ul className="task-results-files">
      {files.map((file) => <li key={file.path}>
        <div className="task-results-name"><FileText size={18} aria-hidden /><span>{file.name}</span></div>
        <div className="task-results-file-actions">
          {file.preview && <a className="task-results-action" href={file.preview} target="_blank" rel="noopener noreferrer" aria-label={`预览 ${file.name}`}><Eye size={17} aria-hidden />预览</a>}
          <a className="task-results-action" href={file.download} download={file.name.split('/').pop()} aria-label={`下载 ${file.name}`}><DownloadSimple size={17} aria-hidden />下载</a>
        </div>
      </li>)}
    </ul> : <p className="task-results-muted">本次任务没有记录成果文件。</p>}
    {verification && <p className="task-results-verification">
      <strong>已记录的验证</strong>
      <span data-failed={verification.failed > 0}>{verification.passed} 项通过，{verification.failed} 项失败</span>
    </p>}
    <footer>
      <button type="button" className="task-results-action task-results-primary" disabled={readOnly} onClick={() => onReview('send')}>{reviewLabel}</button>
      <button type="button" className="task-results-action" onClick={() => onReview('history')}>复核记录</button>
    </footer>
  </section>;
}
