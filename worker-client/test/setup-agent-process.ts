import { setDefaultAgentProcessFactoryForTests } from "../src/agents/process";

setDefaultAgentProcessFactoryForTests(() => ({
  commandExists: () => true,
  execFile: async () => ({ stdout: "claude-sonnet-pm\n", stderr: "" }),
}));
