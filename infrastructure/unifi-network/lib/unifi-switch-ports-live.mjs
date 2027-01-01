/**
 * Live classic API reads and writes for switch ports.
 */

import {
  classicPortProfiles,
  classicRestListWithFallback,
  classicSetDevicePortOverrides,
  classicStatDevices,
  classicActiveStations,
} from "./unifi-api.mjs";

/**
 * @param {{ base: string; apiKey: string; classicSiteKey: string; rejectUnauthorized: boolean }} ctx
 */
export function createLiveSwitchPortApi(ctx) {
  return {
    async listDevices() {
      return classicStatDevices(ctx.base, ctx.apiKey, ctx.classicSiteKey, ctx.rejectUnauthorized);
    },
    async listProfiles() {
      return classicPortProfiles(ctx.base, ctx.apiKey, ctx.classicSiteKey, ctx.rejectUnauthorized);
    },
    async listNetworks() {
      const listed = await classicRestListWithFallback(
        ctx.base,
        ctx.apiKey,
        ctx.classicSiteKey,
        "networkconf",
        ctx.rejectUnauthorized,
      );
      return listed.rows;
    },
    async listStations() {
      return classicActiveStations(ctx.base, ctx.apiKey, ctx.classicSiteKey, ctx.rejectUnauthorized);
    },
    async putPortOverrides(deviceId, portOverrides) {
      return classicSetDevicePortOverrides(
        ctx.base,
        ctx.apiKey,
        ctx.classicSiteKey,
        deviceId,
        portOverrides,
        ctx.rejectUnauthorized,
      );
    },
  };
}

/**
 * @param {ReturnType<typeof createLiveSwitchPortApi>} api
 * @param {(line: string) => void} log
 */
export async function fetchSwitchPortSnapshot(api, log) {
  log("Reading switches: GET …/stat/device");
  const devices = await api.listDevices();
  log(`stat/device rows: ${devices.length}`);
  log("Reading port profiles: GET …/rest/portconf");
  const profiles = await api.listProfiles();
  log(`rest/portconf rows: ${profiles.length}`);
  log("Reading networks: GET …/rest/networkconf");
  const networks = await api.listNetworks();
  log(`rest/networkconf rows: ${networks.length}`);
  log("Reading clients: POST …/stat/sta");
  const stations = await api.listStations();
  log(`stat/sta rows: ${stations.length}`);
  return { devices, profiles, networks, stations };
}
