import { Rpc as AcpRpc } from "../../acp/rpc.mjs"
import { cliFailure, responseError } from "./diagnostics.mjs"

export class Rpc extends AcpRpc {
  constructor(child, handlers = {}, timing) {
    super(child, handlers, { cliFailure, responseError }, timing)
  }
}
