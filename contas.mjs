import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
const usernameFormat = /^[a-z0-9][a-z0-9_-]{2,31}$/;
const normalize = (value) => typeof value === 'string' ? value.trim().toLowerCase() : '';
const publicAccount = ({ username, name, role }) => ({ username, name, role });
const error = (status, message) => Object.assign(new Error(message), { status });

export async function openAccounts(file, legacy) {
  const admin = { username: 'admin', name: 'Administrador', role: 'admin', salt: legacy.salt, hash: legacy.hash };
  const accounts = new Map([[admin.username, admin]]);
  try {
    const saved = JSON.parse(await readFile(file, 'utf8'));
    if (!Array.isArray(saved)) throw new Error('Arquivo de contas inválido.');
    for (const account of saved) {
      if (!usernameFormat.test(account.username) || !/^[a-f0-9]{32}$/.test(account.salt) ||
          !/^[a-f0-9]{64}$/.test(account.hash) || accounts.has(account.username)) {
        throw new Error('Conta inválida no cadastro.');
      }
      accounts.set(account.username, { ...account, role: 'viewer' });
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  let writeQueue = Promise.resolve();
  return {
    current(username) {
      const account = accounts.get(username);
      return account && publicAccount(account);
    },
    async authenticate(username, password) {
      if (typeof password !== 'string' || !password || password.length > 128) return undefined;
      const account = accounts.get(normalize(username));
      const { salt, hash } = account || admin;
      const digest = await derive(password, salt, 32);
      if (!timingSafeEqual(digest, Buffer.from(hash, 'hex')) || !account) return undefined;
      return publicAccount(account);
    },
    list() {
      return [...accounts.values()].map(publicAccount);
    },
    async create(input) {
      const username = normalize(input.username);
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      const password = input.password;
      if (!usernameFormat.test(username) || username === 'admin') throw error(400, 'Use 3 a 32 letras sem acento, números, hífens ou sublinhados no usuário.');
      if (!name || name.length > 64) throw error(400, 'Informe um nome de até 64 caracteres.');
      if (typeof password !== 'string' || password.length < 8 || password.length > 128) throw error(400, 'A senha deve ter de 8 a 128 caracteres.');
      const salt = randomBytes(16).toString('hex');
      const hash = (await derive(password, salt, 32)).toString('hex');
      const account = { username, name, role: 'viewer', salt, hash };
      const operation = writeQueue.then(async () => {
        if (accounts.has(username)) throw error(409, 'Esse nome de usuário já está em uso.');
        const saved = [...accounts.values()].filter((entry) => entry.role !== 'admin');
        const temp = file + '.tmp';
        await writeFile(temp, JSON.stringify([...saved, account]), { mode: 0o600 });
        await rename(temp, file);
        accounts.set(username, account);
        return publicAccount(account);
      });
      writeQueue = operation.catch(() => {});
      return operation;
    },
  };
}
