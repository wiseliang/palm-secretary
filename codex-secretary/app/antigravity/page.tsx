import type { Metadata } from 'next';
import Workspace from './workspace';
import './workspace.css';

export const metadata: Metadata = {
  title: 'Antigravity · 掌心助理',
  description: '在掌心助理中使用 Antigravity 处理项目、对话和文件。',
};

export default function AntigravityPage() {
  return <Workspace />;
}
