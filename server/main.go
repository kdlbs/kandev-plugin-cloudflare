// Command kandev-plugin-cloudflare runs the Cloudflare Sandbox executor provider.
package main

import "github.com/kdlbs/kandev/pluginsdk"

func main() {
	pluginsdk.Serve(&plugin{})
}
