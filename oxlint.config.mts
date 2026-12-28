import config from "@iobroker/ox-config";

export default {
	...config,
	ignorePatterns: [".dev-server/", "admin/", "build/", "dist/", "test/", "widgets/", "**/adapter-config.d.ts"],
};
