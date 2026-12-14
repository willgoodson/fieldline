import { mountPage } from '@/shared/mount';
import './portal.css';
import PortalPage from './PortalPage.vue';

mountPage(PortalPage);

// Installable and usable with no signal: the service worker keeps the app's own files on the phone. The build writes it
// next to the page (/portal/sw.js, see frontend/portal/plugin.ts).
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/portal/sw.js', { scope: '/portal/' }).catch(() => { /* the app still works online */ });
}
