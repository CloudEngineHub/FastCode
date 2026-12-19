import { createTokenWise } from './plugin.ts'
import { afterV2, type Context } from './v2.ts'

export const TokenWise = createTokenWise()

// V1 uses server (the same function as the original named export). V2 uses
// setup and provides structured tool results instead of V1 message hooks.
export default {
  id: 'tokenwise',
  server: TokenWise,
  async setup(ctx: Context) {
    const hooks = await TokenWise({ directory: ctx.location.directory, v2Session: ctx.session })
    const after = hooks['tool.execute.after']
    if (after) await ctx.tool.hook('execute.after', afterV2(after))
  },
}
