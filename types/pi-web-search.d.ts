declare module "pi-web-search" {
	import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";

	const piWebSearch: (pi: ExtensionAPI) => void;
	export default piWebSearch;
}
