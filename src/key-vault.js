const DB_NAME = 'web-bilingual-translator-key-vault';
const STORE_NAME = 'keys';
const KEY_ID = 'api-key';
const VAULT_VERSION = 1;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

let databasePromise = null;
let cryptoKeyPromise = null;

function openDatabase() {
  if (!databasePromise) {
    databasePromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(STORE_NAME)) database.createObjectStore(STORE_NAME);
      };
      request.onsuccess = () => {
        const database = request.result;
        database.onversionchange = () => database.close();
        resolve(database);
      };
      request.onerror = () => reject(request.error || new Error('无法打开本机密钥存储'));
      request.onblocked = () => reject(new Error('本机密钥存储被占用'));
    }).catch(error => {
      databasePromise = null;
      throw error;
    });
  }
  return databasePromise;
}

async function readStoredCryptoKey() {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readonly');
    const request = transaction.objectStore(STORE_NAME).get(KEY_ID);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error || new Error('无法读取本机密钥'));
    transaction.onabort = () => reject(transaction.error || new Error('无法读取本机密钥'));
  });
}

async function storeCryptoKey(cryptoKey) {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    transaction.objectStore(STORE_NAME).put(cryptoKey, KEY_ID);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error('无法保存本机密钥'));
    transaction.onabort = () => reject(transaction.error || new Error('无法保存本机密钥'));
  });
}

async function getCryptoKey(create) {
  if (cryptoKeyPromise) return cryptoKeyPromise;
  if (!create) {
    const existing = await readStoredCryptoKey();
    if (existing) cryptoKeyPromise = Promise.resolve(existing);
    return existing;
  }
  cryptoKeyPromise = (async () => {
    const existing = await readStoredCryptoKey();
    if (existing) return existing;
    const generated = await crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
    await storeCryptoKey(generated);
    return generated;
  })().catch(error => {
    cryptoKeyPromise = null;
    throw error;
  });
  return cryptoKeyPromise;
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function isVaultBoundTo(vault, source) {
  return !!vault && vault.version === VAULT_VERSION && vault.source === source &&
    typeof source === 'string' && source.length > 0 &&
    typeof vault.iv === 'string' && typeof vault.ciphertext === 'string';
}

export async function sealApiKey(apiKey, source) {
  if (typeof apiKey !== 'string' || !apiKey || typeof source !== 'string' || !source) {
    throw new Error('API Key 或服务地址无效');
  }
  const cryptoKey = await getCryptoKey(true);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(source) },
    cryptoKey,
    encoder.encode(apiKey)
  );
  return {
    version: VAULT_VERSION,
    source,
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(ciphertext))
  };
}

export async function openApiKey(vault, source) {
  if (!isVaultBoundTo(vault, source)) throw new Error('尚未为当前地址保存 API Key');
  const cryptoKey = await getCryptoKey(false);
  if (!cryptoKey) throw new Error('本机密钥不可用，请重新输入 API Key 并保存');
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: base64ToBytes(vault.iv), additionalData: encoder.encode(source) },
      cryptoKey,
      base64ToBytes(vault.ciphertext)
    );
    return decoder.decode(plaintext);
  } catch {
    throw new Error('无法解密已保存的 API Key，请重新输入并保存');
  }
}

export async function clearKeyVault() {
  cryptoKeyPromise = null;
  try {
    const database = await openDatabase();
    await new Promise((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME, 'readwrite');
      transaction.objectStore(STORE_NAME).delete(KEY_ID);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error('无法清除本机密钥'));
      transaction.onabort = () => reject(transaction.error || new Error('无法清除本机密钥'));
    });
  } catch (error) {
    // 密文已从 storage.local 删除后，残留的不可导出密钥无法单独恢复旧密钥。
    console.warn('无法清除本机密钥材料', error);
  }
}
