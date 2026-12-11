const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { getProfile, listProfiles, readConfig, profileId } = require('./profiles.cjs');

const accountId = /^cindy-[a-f0-9]{12}-[a-f0-9-]{36}$/;

function bindingPath(group, directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw new Error('Select an independent remote account in Cindy.');
  const folder = path.resolve(directory);
  if (!accountId.test(path.basename(folder)) || path.basename(path.dirname(folder)) !== group
    || path.basename(path.dirname(path.dirname(path.dirname(folder)))) !== 'plugin-engine-accounts') {
    throw new Error('Cindy account directory is invalid.');
  }
  return path.join(folder, 'remote-cli-profile.json');
}

async function loadBinding(group, directory) {
  try {
    return JSON.parse(await fs.readFile(bindingPath(group, directory), 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error('Bind this account to a local remote profile first.');
    throw error;
  }
}

async function resolveProfile(group, directory) {
  if (!directory) {
    const config = readConfig();
    if (config.version === 1) {
      const matching = listProfiles(config).filter((item) => item.group === group);
      if (matching.length === 1) return matching[0];
    }
    throw new Error('Select a separate remote account from the Cindy model picker.');
  }
  const binding = await loadBinding(group, directory);
  const profile = getProfile(binding.id);
  if (profile.group !== group || profile.routeKey !== binding.routeKey) {
    throw new Error('The host or login changed. Register it as a new remote account.');
  }
  return profile;
}

async function bindProfile(group, directory, id) {
  if (typeof id !== 'string' || !profileId.test(id)) throw new Error('Invalid local remote profile ID.');
  const profile = getProfile(id);
  if (profile.group !== group) throw new Error('This profile belongs to a different connector type.');
  const filename = bindingPath(group, directory);
  if (!(await fs.stat(path.dirname(filename))).isDirectory()) throw new Error('Cindy account directory is invalid.');
  const record = { id, routeKey: profile.routeKey };
  const temp = filename + '.' + crypto.randomUUID() + '.tmp';
  try {
    await fs.writeFile(temp, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    try {
      await fs.link(temp, filename);
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const previous = await loadBinding(group, directory);
      if (previous.id !== record.id || previous.routeKey !== record.routeKey) {
        throw new Error('An existing account cannot be silently rebound.');
      }
    }
  } finally {
    await fs.rm(temp, { force: true });
  }
  return profile;
}

function accountDirectory(args) {
  const index = args.indexOf('--cindy-account-dir');
  if (index < 0) return undefined;
  if (!args[index + 1] || args.indexOf('--cindy-account-dir', index + 1) !== -1) {
    throw new Error('Cindy account directory is missing.');
  }
  return args[index + 1];
}

module.exports = { resolveProfile, bindProfile, accountDirectory };
