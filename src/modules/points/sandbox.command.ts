import {
  parsePointsArgs,
  runPointsCommand,
  type PointsAction,
  type PointsCommandDependencies,
} from './commands.js';

export { sandboxPackage } from './commands.js';
export type PointsSandboxAction = PointsAction;
export interface SandboxDependencies extends PointsCommandDependencies {
  provider: NonNullable<PointsCommandDependencies['provider']>;
  checkouts: NonNullable<PointsCommandDependencies['checkouts']>;
  collectorId: string;
}
export const parsePointsSandboxArgs = (args: string[]) => parsePointsArgs(args, 'POINTS_TEST');
export const runPointsSandbox = (action: PointsAction, dependencies: SandboxDependencies) =>
  runPointsCommand(action, dependencies, true);
