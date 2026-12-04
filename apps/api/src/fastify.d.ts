import "fastify";
import type { AuthContext } from "../../../packages/core/src/auth.js";

declare module "fastify" {
  interface FastifyRequest {
    auth?: AuthContext;
  }
}
