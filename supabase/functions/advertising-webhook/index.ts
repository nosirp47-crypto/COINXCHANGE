import { createAdvertisingHandlers } from '../_shared/advertising-handlers.js';
import { createAdvertisingServices } from '../_shared/advertising-runtime.js';

const env = Deno.env.toObject();
Deno.serve(createAdvertisingHandlers({ env, services: options => createAdvertisingServices(env, options) }).webhook);
