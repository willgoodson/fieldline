// Starts a page: loads the shared styles and mounts the root component on #root.
// Every page's main.ts is `mountPage(Page)` plus its own stylesheet import.
import { createApp, type Component } from 'vue';
import './styles/base.css';
import './styles/shared.css';
import './styles/evidence.css';
import './styles/comments.css';

export function mountPage(root: Component): void {
  createApp(root).mount('#root');
}
