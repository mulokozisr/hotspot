import { app, startBackgroundJobs } from './app.js';
import * as auth from './auth.js';
import * as router from './router.js';

const PORT = Number(process.env.PORT || 3000);

auth.ensureAdmin();
startBackgroundJobs();

app.listen(PORT, () => {
  console.log('Hotspot billing running');
  console.log(`  Captive portal: http://localhost:${PORT}/portal/`);
  console.log(`  Admin panel:    http://localhost:${PORT}/admin/`);
  console.log(`  Router mode:    ${router.mode()}`);
});
