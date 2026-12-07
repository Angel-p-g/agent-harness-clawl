/** Command-line argument parsing for the dsh-mini executable. @module */

/** Parsed command-line options. */
export interface CliOptions {
  /** Profile package suffix (`headless` selects `@dsh-mini/profile-headless`). */
  profile: string
  /** Additional patch layers applied after the home patch, in order. */
  patches: string[]
  /** Print the composed entry list instead of booting. */
  dumpConfig: boolean
  /** Working directory applied before profile composition. */
  cwd?: string
  /** Run one prompt non-interactively and exit. */
  once?: string
  /** Resume the most recently created stored session. */
  continue: boolean
  /** Resume one stored session by id. */
  resume?: string
  /** Print stored sessions and exit. */
  listSessions: boolean
  /** Model provider route override. */
  provider?: string
  /** Model id override. */
  model?: string
  help: boolean
  version: boolean
}

export const USAGE = `dsh-mini [profile] [options]

  headless              profile name; defaults to "headless"
  --patch <file>        apply one extra patch layer (repeatable)
  --dump-config         print the composed entry list and exit
  --once <prompt>       run a single turn, print the reply, and exit
  --continue, -c        resume the most recently created stored session
  --resume <id>         resume one stored session by id
  --list-sessions       list stored sessions and exit
  --cwd <path>          working directory for fs-local and runtime context
  --provider <route>    model provider route (zhipu | seed | deepseek | openai | openai-responses)
  --model <id>          model id for the selected provider (zhipu defaults to glm-z1-flash)
  --help, -h            show this help
  --version, -v         print the version

Environment:
  ZHIPU_API_KEY         Zhipu GLM model credentials (default route when present)
  TAVILY_API_KEY        Tavily Search (web-search) and Extract (web-fetch) credentials
  DEEPSEEK_API_KEY      DeepSeek model credentials
  ARK_API_KEY           Doubao Seed (Volcengine Ark) credentials
  OPENAI_API_KEY        OpenAI credentials (Responses API route when present)
  NO_COLOR              disable color output
`

/** Parse argv (without the executable and script path). */
export function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    profile: 'headless',
    patches: [],
    dumpConfig: false,
    continue: false,
    listSessions: false,
    help: false,
    version: false,
  }
  let profileSeen = false
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!
    switch (arg) {
      case '--help':
      case '-h':
        options.help = true
        break
      case '--version':
      case '-v':
        options.version = true
        break
      case '--dump-config':
        options.dumpConfig = true
        break
      case '--patch':
        options.patches.push(requiredValue(argv, ++index, arg))
        break
      case '--once':
        options.once = requiredValue(argv, ++index, arg)
        break
      case '--continue':
      case '-c':
        options.continue = true
        break
      case '--resume':
        options.resume = requiredValue(argv, ++index, arg)
        break
      case '--list-sessions':
        options.listSessions = true
        break
      case '--cwd':
        options.cwd = requiredValue(argv, ++index, arg)
        break
      case '--provider':
        options.provider = requiredValue(argv, ++index, arg)
        break
      case '--model':
        options.model = requiredValue(argv, ++index, arg)
        break
      default:
        if (arg.startsWith('-')) throw new Error(`unknown option: ${arg}\n\n${USAGE}`)
        if (profileSeen) throw new Error(`unexpected argument: ${arg}\n\n${USAGE}`)
        options.profile = arg
        profileSeen = true
    }
  }
  const resumeModes = Number(options.continue) + Number(options.resume !== undefined) + Number(options.listSessions)
  if (resumeModes > 1) throw new Error('--continue, --resume, and --list-sessions are mutually exclusive\n\n' + USAGE)
  return options
}

function requiredValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index]
  if (value === undefined || value.startsWith('-')) throw new Error(`${flag} requires a value\n\n${USAGE}`)
  return value
}
