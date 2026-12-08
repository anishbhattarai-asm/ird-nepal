#!/usr/bin/env node
// The `cbms` command. Run `cbms help` for usage.
import { run } from '../dist/index.js';

const code = await run(process.argv.slice(2));
// Exit even if the config left a database client open.
process.exit(code);
