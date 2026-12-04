// A child for account.test.ts: print what `firstLine` reads from this process's stdin, as JSON.
import { firstLine } from "../src/account.ts";

process.stdout.write(JSON.stringify(await firstLine()));
