// The API browser at /docs/: Swagger UI over the contract at /openapi.json (the same viewer the old server used).
import 'swagger-ui-dist/swagger-ui.css';
import SwaggerUIBundle from 'swagger-ui-dist/swagger-ui-es-bundle.js';
import './docs.css';

// Swagger UI's own dark theme hangs off html.dark-mode; follow the app's data-theme (set by theme-init before paint).
const html = document.documentElement;
const syncDark = () => html.classList.toggle('dark-mode', html.dataset.theme === 'dark');
syncDark();
new MutationObserver(syncDark).observe(html, { attributes: true, attributeFilter: ['data-theme'] });

SwaggerUIBundle({
  url: '/openapi.json',
  dom_id: '#swagger-ui',
  deepLinking: true,
  persistAuthorization: true,
  tryItOutEnabled: false,
  docExpansion: 'list',
  defaultModelsExpandDepth: 0,
  displayRequestDuration: true,
  filter: true,
});
