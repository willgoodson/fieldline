// Work orders: find any job (/workorders/?filters) and open its full page (/workorders/#job=<id>). A plain client of the public API.
import { startApp } from '/shared/app.js';
import { initList, leaveList, showList } from './list.js';
import { leaveJob, showJob } from './job.js';

let me = null;
let cameFromList = false;

const jobIdFromHash = () => {
  const m = /^#job=(.+)$/.exec(location.hash);
  return m ? decodeURIComponent(m[1]) : null;
};

function goList() {
  // Back to the list the person came from keeps its filters and scroll; otherwise open the list fresh.
  if (cameFromList) history.back();
  else {
    history.pushState(null, '', `${location.pathname}${location.search}`);
    route();
  }
}

let current = null;
function route() {
  if (!me) return;
  const id = jobIdFromHash();
  if (id) {
    if (current === 'list') { leaveList(); cameFromList = true; }
    current = 'job';
    showJob(id, me, { onBack: goList });
  } else {
    if (current === 'job') leaveJob();
    cameFromList = false;
    current = 'list';
    showList();
  }
}

window.addEventListener('hashchange', route);

startApp({
  allow: (m) => (['admin', 'dispatcher', 'department_lead', 'read_only'].includes(m.role)
    ? null : 'This page is for the office: dispatchers, department leads, admins and read-only users. Field techs and contractors: use the Field app.'),
  onReady: async (m) => {
    me = m;
    await initList();
    route();
  },
});
