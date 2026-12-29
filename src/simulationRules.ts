// The replay format is independent of the physics rules. Before this field
// existed, breakable obstacles tested only the first Box2D contact.
export const CURRENT_SIMULATION_RULESET = 2 as const;
export type SimulationRuleset = 1 | typeof CURRENT_SIMULATION_RULESET;

export function isSimulationRuleset(value: unknown): value is SimulationRuleset {
  return value === 1 || value === CURRENT_SIMULATION_RULESET;
}
