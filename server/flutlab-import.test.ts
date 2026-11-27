import "dotenv/config";
import { describe, expect, it } from "vitest";

// Manual environment check: needs FLUTLAB_IMPORT_CONFIRMED=true and the app on 127.0.0.1:3000. Opt-in: set RUN_FLUTLAB_IMPORT_CHECK=1 to run.
const optIn = process.env.RUN_FLUTLAB_IMPORT_CHECK === "1";

describe.skipIf(!optIn)("FlutLab import configuration", () => {
  it("enables the requested import mode and keeps the app endpoint reachable", async () => {
    expect(process.env.FLUTLAB_IMPORT_CONFIRMED).toBe("true");

    const response = await fetch("http://127.0.0.1:3000/");
    expect(response.status).toBeLessThan(500);
  });
});

