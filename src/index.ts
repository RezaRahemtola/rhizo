import { installConsoleLevels } from "./log.js";
import { start } from "./main.js";

installConsoleLevels();
await start(process.env);
