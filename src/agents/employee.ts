import type { Employee } from '../orchestration/types.js';

/** What a business supplies to add an employee to the engine. Everything else has a safe default. */
export type EmployeeSpec = Pick<Employee, 'id' | 'name' | 'title' | 'remit' | 'persona' | 'tools' | 'voice'> & Partial<Omit<Employee, 'id' | 'name' | 'title' | 'remit' | 'persona' | 'tools' | 'voice'>>;

const DEFAULT_HOLD = ['One moment.', 'Let me have a look.'];

/**
 * Builds one employee for the engine, checked: every action named must exist, and an employee with a remit says what they
 * cannot do. This is the single way any employee (phone line, one-to-one, stand-up) is described, so each one gets the
 * same behaviour: turn-taking, goodbye handling, only real colleagues, no invented facts, always ending with an action.
 */
export function defineEmployee(spec: EmployeeSpec, known: readonly string[]): Employee {
  const bad = (m: string): never => {
    throw new Error(`Employee ${spec.id || '(no id)'}: ${m}`);
  };
  if (!spec.id.trim()) bad('needs an id');
  if (!spec.name.trim()) bad('needs a name');
  if (!spec.voice.trim()) bad('needs a voice');
  const unknown = spec.tools.filter((t) => !known.includes(t));
  if (unknown.length) bad(`uses actions that do not exist: ${unknown.join(', ')}`);
  if (spec.can?.length && !spec.cannot?.length) bad('lists what they can do but not what they cannot');
  return { available: true, holdLines: DEFAULT_HOLD, ...spec, tools: [...new Set(spec.tools)] };
}
