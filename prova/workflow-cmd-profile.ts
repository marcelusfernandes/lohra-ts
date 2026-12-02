// Issue #1008 (B1, part of #949): `lohra workflow` subcommands accept
// `--profile` through COMMON_FLAGS and read that profile's home.
// `tests/workflow-profile-flag.test.ts` seeds a template, a run, an audit
// event and a notice only under the profile and checks the base home does
// not see them. The environment does not set LOHRA_PROFILE. No network.
import type { Declaracao } from "../scripts/prova/tipos.js";

export default {
  unit: ["tests/workflow-profile-flag.test.ts"],
} satisfies Declaracao;
