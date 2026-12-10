import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stubExecutable } from "../helpers/stub-executable.js";

const mocks = vi.hoisted(() => ({
	connections: [] as Array<{
		stop: ReturnType<typeof vi.fn>;
		close: ReturnType<typeof vi.fn>;
		request: ReturnType<typeof vi.fn>;
	}>,
	spawnedStop: vi.fn(async () => true),
	failProbe: false,
}));

vi.mock("../../server/spawn-child.js", async (importOriginal) => {
	const real = await importOriginal<typeof import("../../server/spawn-child.js")>();
	return {
		...real,
		spawnChildPiped: () => ({
			child: {},
			stop: mocks.spawnedStop,
		}),
	};
});

vi.mock("../../server/universal/acp/index.js", async (importOriginal) => {
	const real = await importOriginal<typeof import("../../server/universal/acp/index.js")>();
	class FakeAcpConnection {
		initialize = vi.fn(async () => ({}));
		stop = vi.fn(async () => {
			await mocks.spawnedStop();
			this.close();
		});
		close = vi.fn();
		request = vi.fn(async (method: string) => {
			if (method === "session/new") {
				if (mocks.failProbe) throw new Error("probe failed");
				return {
					sessionId: "probe-session",
					configOptions: [
						{
							id: "model",
							category: "model",
							type: "select",
							currentValue: '["deepseek-official","deepseek-v4-flash"]',
							options: [
								{
									group: "deepseek-official",
									name: "DeepSeek",
									options: [
										{ value: '["deepseek-official","deepseek-v4-flash"]', name: "deepseek-v4-flash" },
										{ value: '["deepseek-official","deepseek-v4"]', name: "deepseek-v4" },
									],
								},
							],
						},
					],
				};
			}
			return {};
		});
		constructor() {
			mocks.connections.push(this);
		}
	}
	return { ...real, AcpConnection: FakeAcpConnection };
});

import { DshAcpDriver } from "../../server/universal/drivers/dsh-acp-driver.js";

const roots: string[] = [];
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "dsh-acp-cleanup-test-"));
	roots.push(dir);
	return dir;
}

afterEach(async () => {
	mocks.connections.length = 0;
	mocks.spawnedStop.mockClear();
	mocks.failProbe = false;
	for (const dir of roots.splice(0)) {
		await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
});

describe("DSH ACP model probe cleanup", () => {
	it("stops the probe process tree after a successful model discovery", async () => {
		const root = tempDir();
		const bin = stubExecutable(join(root, "bin", "dsh"));
		const driver = new DshAcpDriver(root, { executablePath: bin.base, dataDir: root });

		const models = await driver.listModels(true);

		expect(models.map((model) => model.id)).toContain("default");
		expect(mocks.connections).toHaveLength(1);
		expect(mocks.connections[0].request).toHaveBeenCalledWith("session/new", expect.anything(), 10_000);
		expect(mocks.connections[0].stop).toHaveBeenCalledTimes(1);
		expect(mocks.spawnedStop).toHaveBeenCalledTimes(1);
		await driver.dispose();
	});

	it("still stops the probe process tree when model discovery fails", async () => {
		const root = tempDir();
		const bin = stubExecutable(join(root, "bin", "dsh"));
		const driver = new DshAcpDriver(root, { executablePath: bin.base, dataDir: root });
		mocks.failProbe = true;

		await driver.listModels(true);

		expect(mocks.connections).toHaveLength(1);
		expect(mocks.connections[0].stop).toHaveBeenCalledTimes(1);
		expect(mocks.spawnedStop).toHaveBeenCalledTimes(1);
		await driver.dispose();
	});
});
