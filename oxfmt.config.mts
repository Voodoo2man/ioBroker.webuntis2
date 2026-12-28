import config from "@iobroker/ox-config/oxfmt.config.mjs";

export default {
	...config,
	useTabs: true,
	singleQuote: false,
	ignorePatterns: [...config.ignorePatterns, "admin/", "build/", "dist/", "widgets/", ".dev-server/"],
};
