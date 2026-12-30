//! Apple Keychain storage for iOS credentials and device pairing keys.
//!
//! Mirrors the macOS `/usr/bin/security` helpers in `lib.rs`: items are
//! generic passwords keyed by service + account (`user@[host]:port`), and
//! are available after first unlock on this device only.

use std::ffi::{c_char, c_void, CString};

type CFTypeRef = *const c_void;

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    static kCFBooleanTrue: CFTypeRef;
    static kCFTypeDictionaryKeyCallBacks: u8;
    static kCFTypeDictionaryValueCallBacks: u8;
    fn CFDictionaryCreate(
        allocator: *const c_void,
        keys: *const *const c_void,
        values: *const *const c_void,
        num_values: isize,
        key_callbacks: *const c_void,
        value_callbacks: *const c_void,
    ) -> CFTypeRef;
    fn CFStringCreateWithCString(
        allocator: *const c_void,
        c_str: *const c_char,
        encoding: u32,
    ) -> CFTypeRef;
    fn CFDataCreate(allocator: *const c_void, bytes: *const u8, length: isize) -> CFTypeRef;
    fn CFDataGetLength(data: CFTypeRef) -> isize;
    fn CFDataGetBytePtr(data: CFTypeRef) -> *const u8;
    fn CFRelease(cf: *const c_void);
}

const KCF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;

#[link(name = "Security", kind = "framework")]
extern "C" {
    static kSecClass: CFTypeRef;
    static kSecClassGenericPassword: CFTypeRef;
    static kSecAttrService: CFTypeRef;
    static kSecAttrAccount: CFTypeRef;
    static kSecValueData: CFTypeRef;
    static kSecReturnData: CFTypeRef;
    static kSecMatchLimit: CFTypeRef;
    static kSecMatchLimitOne: CFTypeRef;
    static kSecAttrAccessible: CFTypeRef;
    static kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly: CFTypeRef;
    fn SecItemAdd(attributes: CFTypeRef, result: *mut CFTypeRef) -> i32;
    fn SecItemUpdate(query: CFTypeRef, attributes: CFTypeRef) -> i32;
    fn SecItemCopyMatching(query: CFTypeRef, result: *mut CFTypeRef) -> i32;
    fn SecItemDelete(query: CFTypeRef) -> i32;
}

const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;
const ERR_SEC_DUPLICATE_ITEM: i32 = -25299;

/// A CoreFoundation object; owned references are released on drop, while
/// borrowed Security-framework constants are left untouched.
struct Cf {
    ptr: CFTypeRef,
    owned: bool,
}

impl Cf {
    fn borrowed(ptr: CFTypeRef) -> Self {
        Self { ptr, owned: false }
    }

    fn string(value: &str) -> Result<Self, String> {
        let c = CString::new(value).map_err(|e| e.to_string())?;
        let ptr = unsafe {
            CFStringCreateWithCString(std::ptr::null(), c.as_ptr(), KCF_STRING_ENCODING_UTF8)
        };
        if ptr.is_null() {
            return Err("Could not allocate a Keychain string".into());
        }
        Ok(Self { ptr, owned: true })
    }

    fn data(bytes: &[u8]) -> Result<Self, String> {
        let ptr = unsafe { CFDataCreate(std::ptr::null(), bytes.as_ptr(), bytes.len() as isize) };
        if ptr.is_null() {
            return Err("Could not allocate Keychain data".into());
        }
        Ok(Self { ptr, owned: true })
    }

    fn dict(entries: &[(&Cf, &Cf)]) -> Result<Self, String> {
        let keys: Vec<*const c_void> = entries.iter().map(|(k, _)| k.ptr).collect();
        let values: Vec<*const c_void> = entries.iter().map(|(_, v)| v.ptr).collect();
        let ptr = unsafe {
            CFDictionaryCreate(
                std::ptr::null(),
                keys.as_ptr(),
                values.as_ptr(),
                entries.len() as isize,
                &kCFTypeDictionaryKeyCallBacks as *const u8 as *const c_void,
                &kCFTypeDictionaryValueCallBacks as *const u8 as *const c_void,
            )
        };
        if ptr.is_null() {
            return Err("Could not allocate a Keychain dictionary".into());
        }
        Ok(Self { ptr, owned: true })
    }
}

impl Drop for Cf {
    fn drop(&mut self) {
        if self.owned && !self.ptr.is_null() {
            unsafe { CFRelease(self.ptr) }
        }
    }
}

fn find_query(service: &Cf, account: &Cf) -> Result<Cf, String> {
    Cf::dict(&[
        (unsafe { &Cf::borrowed(kSecClass) }, unsafe { &Cf::borrowed(kSecClassGenericPassword) }),
        (&Cf::borrowed(unsafe { kSecAttrService }), service),
        (&Cf::borrowed(unsafe { kSecAttrAccount }), account),
    ])
}

fn keychain_error(prefix: &str, status: i32) -> String {
    if status == -34018 {
        return "当前应用签名缺少钥匙串权限，请使用 Xcode 正常签名后重新安装。".into();
    }
    format!("{prefix} (OSStatus {status})")
}

pub fn save(service: &str, account: &str, password: &str) -> Result<(), String> {
    let service_cf = Cf::string(service)?;
    let account_cf = Cf::string(account)?;
    let data_cf = Cf::data(password.as_bytes())?;
    let class_key = Cf::borrowed(unsafe { kSecClass });
    let class_value = Cf::borrowed(unsafe { kSecClassGenericPassword });
    let service_key = Cf::borrowed(unsafe { kSecAttrService });
    let account_key = Cf::borrowed(unsafe { kSecAttrAccount });
    let value_key = Cf::borrowed(unsafe { kSecValueData });
    let accessible_key = Cf::borrowed(unsafe { kSecAttrAccessible });
    let accessible_value = Cf::borrowed(unsafe { kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly });

    // Update an existing item in place so a failed save never deletes it.
    let attributes = Cf::dict(&[
        (&class_key, &class_value),
        (&service_key, &service_cf),
        (&account_key, &account_cf),
        (&value_key, &data_cf),
        (&accessible_key, &accessible_value),
    ])?;
    let added = unsafe { SecItemAdd(attributes.ptr, std::ptr::null_mut()) };
    if added == ERR_SEC_DUPLICATE_ITEM {
        let query = find_query(&service_cf, &account_cf)?;
        let changes = Cf::dict(&[(&value_key, &data_cf), (&accessible_key, &accessible_value)])?;
        let updated = unsafe { SecItemUpdate(query.ptr, changes.ptr) };
        return if updated == 0 {
            Ok(())
        } else {
            Err(keychain_error("Keychain update failed", updated))
        };
    }
    if added != 0 {
        return Err(keychain_error("Keychain save failed", added));
    }
    Ok(())
}

pub fn get(service: &str, account: &str) -> Result<String, String> {
    let service_cf = Cf::string(service)?;
    let account_cf = Cf::string(account)?;
    let class_key = Cf::borrowed(unsafe { kSecClass });
    let class_value = Cf::borrowed(unsafe { kSecClassGenericPassword });
    let service_key = Cf::borrowed(unsafe { kSecAttrService });
    let account_key = Cf::borrowed(unsafe { kSecAttrAccount });
    let return_key = Cf::borrowed(unsafe { kSecReturnData });
    let true_value = Cf::borrowed(unsafe { kCFBooleanTrue });
    let match_key = Cf::borrowed(unsafe { kSecMatchLimit });
    let match_one = Cf::borrowed(unsafe { kSecMatchLimitOne });

    let query = Cf::dict(&[
        (&class_key, &class_value),
        (&service_key, &service_cf),
        (&account_key, &account_cf),
        (&return_key, &true_value),
        (&match_key, &match_one),
    ])?;
    let mut result: CFTypeRef = std::ptr::null();
    let status = unsafe { SecItemCopyMatching(query.ptr, &mut result) };
    if status == ERR_SEC_ITEM_NOT_FOUND {
        return Err("Item not found in Keychain".into());
    }
    if status != 0 || result.is_null() {
        return Err(keychain_error("Keychain lookup failed", status));
    }
    let result = Cf { ptr: result, owned: true };
    let bytes = unsafe {
        let len = CFDataGetLength(result.ptr);
        if len < 0 {
            return Err("Keychain returned invalid data".into());
        }
        let ptr = CFDataGetBytePtr(result.ptr);
        if len == 0 {
            Vec::new()
        } else if ptr.is_null() {
            return Err("Keychain returned empty data".into());
        } else {
            std::slice::from_raw_parts(ptr, len as usize).to_vec()
        }
    };
    String::from_utf8(bytes).map_err(|e| format!("Decode stored password: {e}"))
}

pub fn delete(service: &str, account: &str) -> Result<(), String> {
    let service_cf = Cf::string(service)?;
    let account_cf = Cf::string(account)?;
    let query = find_query(&service_cf, &account_cf)?;
    let status = unsafe { SecItemDelete(query.ptr) };
    if status == 0 || status == ERR_SEC_ITEM_NOT_FOUND {
        Ok(())
    } else {
        Err(keychain_error("Keychain delete failed", status))
    }
}
