import { createApp, createContext, startHousekeeping } from './app.js';
import { razorpayMode } from './config.js';
import { seedIfEmpty } from './seed.js';

const ctx = createContext();
seedIfEmpty(ctx);
startHousekeeping(ctx);
const app = createApp(ctx);

app.listen(ctx.config.port, () => {
  console.log(`Dairy backend listening on :${ctx.config.port}  (payments: ${razorpayMode(ctx.config)}, dev tools: ${ctx.config.devTools ? 'on' : 'off'})`);
});
