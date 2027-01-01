// The application commands a workflow declares in code, which enabling it registers with Discord.

/** A slash command or context menu entry as Discord's API takes it. Name and type identify it. */
export interface DeclaredCommand {
  readonly name: string
  /** Discord's `ApplicationCommandType`, always written out. */
  readonly type: number
  readonly [field: string]: unknown
}

/** An enabled workflow and the commands its revision declares. */
export interface WorkflowCommands {
  readonly workflowName: string
  readonly commands: ReadonlyArray<DeclaredCommand>
}

/** What names a command: a bot has only one of each type and name. */
export type CommandName = Pick<DeclaredCommand, 'name' | 'type'>

/** A command a workflow registered with Discord. */
export interface RegisteredCommand extends CommandName {
  /** Discord's ID for it, or null while none was heard. */
  readonly id: string | null
  /** The command as Discord last took it, or null once it was asked to change or remove it since. */
  readonly command: DeclaredCommand | null
  /**
   * While `command` is null, when Discord was first and last asked to make or change it, in epoch
   * milliseconds; null when it was only asked to remove it.
   */
  readonly firstAsked: number | null
  readonly lastAsked: number | null
}

const MENUS: Readonly<Record<number, string>> = {
  2: 'user menu',
  3: 'message menu',
}

/** A command as people know it: `/shop`, or `Report (message menu)`. */
export const commandLabel = ({ name, type }: CommandName) =>
  MENUS[type] === undefined ? `/${name}` : `${name} (${MENUS[type]})`
