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

/** A command as a workflow last registered it with Discord. */
export interface RegisteredCommand {
  readonly workflowName: string
  /** Discord's ID for it. */
  readonly id: string
  readonly command: DeclaredCommand
}

const MENUS: Readonly<Record<number, string>> = {
  2: 'user menu',
  3: 'message menu',
  4: 'entry point',
}

/** A command as people know it: `/shop`, or `Report (message menu)`. */
export const commandLabel = ({ name, type }: Pick<DeclaredCommand, 'name' | 'type'>) =>
  MENUS[type] === undefined ? `/${name}` : `${name} (${MENUS[type]})`
