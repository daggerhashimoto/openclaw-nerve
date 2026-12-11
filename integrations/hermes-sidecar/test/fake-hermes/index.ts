/**
 * Start a fake Hermes with every API area registered. Areas are listed once, here; a method group
 * fills its own area file.
 */
import { register as approvals } from './approvals.js';
import { register as capabilities } from './capabilities.js';
import { register as clarify } from './clarify.js';
import { register as jobs } from './jobs.js';
import { register as models } from './models.js';
import { register as runs } from './runs.js';
import { FakeHermes, type FakeHermesOptions } from './server.js';
import { register as sessions } from './sessions.js';
import { register as skills } from './skills.js';
import { register as usage } from './usage.js';

export { FakeHermes, FAKE_API_KEY } from './server.js';
export { CANNED_STOP_REPLY, type ControlSpec, type Step } from './store.js';

const AREAS = [capabilities, sessions, runs, jobs, models, skills, approvals, clarify, usage];

export async function startFakeHermes(options: FakeHermesOptions = {}): Promise<FakeHermes> {
  const fake = new FakeHermes(options);
  for (const register of AREAS) register(fake);
  await fake.listen();
  return fake;
}
