import { MessagePort } from "node:worker_threads";
import { attachNetworkClient, prepareHttpClient } from "@browser-engine/guest/network-service";
import { RendererChannel, type RendererPacket } from "./renderer-channel.js";

if (!process.send || process.env["SHIA_RENDERER_CHILD"] !== "1") throw new Error("Missing browser network channel");

const browser = new RendererChannel(false, packet => {
  if (process.connected) process.send!(packet, (error: Error | null) => { if (error) process.exit(1); });
});

process.on("disconnect", () => process.exit(0));
process.on("message", (packet: RendererPacket) => {
  browser.receive(packet, (value, ports) => {
    const command = value as { type?: string; port?: MessagePort } | null;
    if (command?.type === "prepare-http" && !ports.length) {
      try { prepareHttpClient(); }
      catch (error) {
        if (process.env["SHIA_NETWORK_ERRORS"] === "1") console.error(error);
      }
      return;
    }
    if (command?.type !== "attach" || ports.length !== 1 || !(command.port instanceof MessagePort) || ports[0] !== command.port) {
      for (const port of ports) port.close();
      throw new Error("Invalid network attachment");
    }
    attachNetworkClient(command.port);
  });
});
