#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <aclapi.h>
#include <bcrypt.h>
#include <psapi.h>
#include <sddl.h>
#include <shellapi.h>
#include <tlhelp32.h>
#include <shlobj.h>

#include <algorithm>
#include <array>
#include <cstring>
#include <filesystem>
#include <stdexcept>
#include <string>
#include <vector>

namespace fs = std::filesystem;

namespace {
constexpr wchar_t kHelperName[] = L"AzurModLaunch.exe";
constexpr wchar_t kCompanionFolder[] = L"AzurModCompanion";
constexpr wchar_t kGameName[] = L"AzurPromiliaJP.exe";
constexpr wchar_t kArguments[] = L" -dx11 -start=azurpromilia_launcher";
constexpr DWORD kPidMarker = 0x40000000;
constexpr int kInvalidRequest = 2;
constexpr int kFailed = 3;
constexpr int kCancelled = 4;
constexpr int kUnprotected = 5;

struct Handle {
  HANDLE value = nullptr;
  ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
  Handle() = default;
  explicit Handle(HANDLE h) : value(h) {}
  Handle(const Handle&) = delete;
  Handle& operator=(const Handle&) = delete;
  explicit operator bool() const { return value && value != INVALID_HANDLE_VALUE; }
};

struct LocalMemory {
  HLOCAL value = nullptr;
  ~LocalMemory() { if (value) LocalFree(value); }
};

struct Error {
  std::wstring message;
};

bool Equal(const std::wstring& lhs, const std::wstring& rhs) {
  return CompareStringOrdinal(lhs.c_str(), -1, rhs.c_str(), -1, TRUE) == CSTR_EQUAL;
}

[[noreturn]] void LastError(const wchar_t* operation) {
  const auto code = GetLastError();
  throw Error{std::wstring(operation) + L" (Win32 " + std::to_wstring(code) + L")."};
}

fs::path ProgramFiles() {
  PWSTR raw = nullptr;
  if (FAILED(SHGetKnownFolderPath(FOLDERID_ProgramFiles, 0, nullptr, &raw))) {
    throw Error{L"Windows Program Files could not be located."};
  }
  const fs::path result(raw);
  CoTaskMemFree(raw);
  return result;
}

fs::path ThisExecutable() {
  std::wstring buf(32768, L'\0');
  const DWORD length = GetModuleFileNameW(nullptr, buf.data(), static_cast<DWORD>(buf.size()));
  if (!length || length >= buf.size()) LastError(L"Reading the helper path failed");
  buf.resize(length);
  return buf;
}

bool TrustedOwner(PSID sid) {
  if (IsWellKnownSid(sid, WinLocalSystemSid) || IsWellKnownSid(sid, WinBuiltinAdministratorsSid)) return true;
  LocalMemory memory;
  if (!ConvertStringSidToSidW(
      L"S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464", &memory.value)) return false;
  return EqualSid(sid, memory.value) != FALSE;
}

constexpr DWORD kChangeIdentity = DELETE | WRITE_DAC | WRITE_OWNER | FILE_DELETE_CHILD;
constexpr DWORD kChangeContents = FILE_WRITE_DATA | FILE_APPEND_DATA | FILE_WRITE_EA | FILE_WRITE_ATTRIBUTES;

bool Protected(const fs::path& file, DWORD prohibited = kChangeIdentity | kChangeContents) {
  Handle handle(CreateFileW(file.c_str(), READ_CONTROL | FILE_READ_ATTRIBUTES,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
  if (!handle) return false;
  BY_HANDLE_FILE_INFORMATION info{};
  if (!GetFileInformationByHandle(handle.value, &info) ||
      (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) return false;
  if (!(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) && info.nNumberOfLinks != 1) return false;
  std::wstring resolved(32768, L'\0');
  const auto length = GetFinalPathNameByHandleW(handle.value, resolved.data(), static_cast<DWORD>(resolved.size()),
      FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  if (!length || length >= resolved.size()) return false;
  resolved.resize(length);
  if (resolved.rfind(LR"(\\?\)", 0) != 0 || !Equal(resolved.substr(4), file.wstring())) return false;

  PSID owner = nullptr;
  PACL dacl = nullptr;
  LocalMemory descriptor;
  PSECURITY_DESCRIPTOR raw = nullptr;
  const DWORD error = GetSecurityInfo(handle.value, SE_FILE_OBJECT,
      OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION, &owner, nullptr, &dacl, nullptr, &raw);
  descriptor.value = raw;
  if (error != ERROR_SUCCESS || !owner || !dacl || !TrustedOwner(owner)) return false;

  // Program Files descendants must be immutable to standard users. The contents
  // are checked individually because inheritance can be overridden.
  GENERIC_MAPPING types{FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_GENERIC_EXECUTE, FILE_ALL_ACCESS};
  for (DWORD i = 0; i < dacl->AceCount; ++i) {
    void* entry = nullptr;
    if (!GetAce(dacl, i, &entry)) return false;
    const auto* header = static_cast<const ACE_HEADER*>(entry);
    if (header->AceFlags & INHERIT_ONLY_ACE) continue;
    if (header->AceType == ACCESS_DENIED_ACE_TYPE) continue;
    if (header->AceType != ACCESS_ALLOWED_ACE_TYPE ||
        header->AceSize < sizeof(ACCESS_ALLOWED_ACE)) return false;
    auto* ace = static_cast<ACCESS_ALLOWED_ACE*>(entry);
    DWORD mask = ace->Mask;
    MapGenericMask(&mask, &types);
    PSID trustee = &ace->SidStart;
    if ((mask & prohibited) && (!IsValidSid(trustee) || !TrustedOwner(trustee))) return false;
  }
  return true;
}

void RequireProtected(const fs::path& file) {
  if (!Protected(file)) throw Error{L"Ordinary Windows users can modify this location, or it could not be verified:\n" + file.wstring()};
}

void RequireProtectedUnder(const fs::path& root, const fs::path& file) {
  std::vector<fs::path> chain;
  for (fs::path current = file; !current.empty() && current != current.root_path();
       current = current.parent_path()) {
    chain.push_back(current);
    if (Equal(current.wstring(), root.wstring())) {
      // Check ancestors before opening descendants so a junction cannot redirect an elevated read.
      for (auto part = chain.rbegin(); part != chain.rend(); ++part) RequireProtected(*part);
      return;
    }
  }
  throw Error{L"Administrator launch requires a protected location under Program Files."};
}

void RequireProtectedGamePath(const fs::path& file) {
  const fs::path volume = file.root_path();
  DWORD flags = 0;
  // Creating an unrelated sibling at the drive root does not allow replacing
  // a protected game directory. The root still must protect its ACL and children.
  if (GetDriveTypeW(volume.c_str()) != DRIVE_FIXED ||
      !GetVolumeInformationW(volume.c_str(), nullptr, 0, nullptr, nullptr, &flags, nullptr, 0) ||
      !(flags & FILE_PERSISTENT_ACLS) ||
      !Protected(volume, kChangeIdentity | FILE_WRITE_ATTRIBUTES | FILE_WRITE_EA)) {
    throw Error{L"The game must be on a protected local Windows volume with persistent file permissions."};
  }
  std::vector<fs::path> chain;
  for (fs::path current = file; current != volume && !current.empty(); current = current.parent_path()) {
    chain.push_back(current);
  }
  for (auto part = chain.rbegin(); part != chain.rend(); ++part) RequireProtected(*part);
}

void RequireProtectedTree(const fs::path& root) {
  RequireProtected(root);
  for (const auto& entry : fs::recursive_directory_iterator(root)) RequireProtected(entry.path());
}

bool IsHash(const std::wstring& value) {
  if (value.size() != 64) return false;
  return value.find_first_not_of(L"0123456789abcdef") == std::wstring::npos;
}

struct HashAlgorithm {
  BCRYPT_ALG_HANDLE value = nullptr;
  ~HashAlgorithm() { if (value) BCryptCloseAlgorithmProvider(value, 0); }
};
struct HashObject {
  BCRYPT_HASH_HANDLE value = nullptr;
  ~HashObject() { if (value) BCryptDestroyHash(value); }
};

std::wstring HashFile(const fs::path& file) {
  Handle handle(CreateFileW(file.c_str(), GENERIC_READ, FILE_SHARE_READ,
      nullptr, OPEN_EXISTING, FILE_FLAG_SEQUENTIAL_SCAN, nullptr));
  if (!handle) LastError(L"Opening the game or loader for verification failed");
  HashAlgorithm algorithm;
  HashObject hash;
  if (BCryptOpenAlgorithmProvider(&algorithm.value, BCRYPT_SHA256_ALGORITHM, nullptr, 0) < 0 ||
      BCryptCreateHash(algorithm.value, &hash.value, nullptr, 0, nullptr, 0, 0) < 0) {
    throw Error{L"Windows could not initialize SHA-256."};
  }
  std::array<UCHAR, 65536> buffer{};
  DWORD count = 0;
  do {
    if (!ReadFile(handle.value, buffer.data(), static_cast<DWORD>(buffer.size()), &count, nullptr)) {
      LastError(L"Reading the game or loader for verification failed");
    }
    if (count && BCryptHashData(hash.value, buffer.data(), count, 0) < 0) {
      throw Error{L"Windows could not hash the game or loader."};
    }
  } while (count);

  std::array<UCHAR, 32> digest{};
  if (BCryptFinishHash(hash.value, digest.data(), static_cast<DWORD>(digest.size()), 0) < 0) {
    throw Error{L"Windows could not finish verifying the game or loader."};
  }
  std::wstring result;
  for (const auto byte : digest) {
    result += L"0123456789abcdef"[byte >> 4];
    result += L"0123456789abcdef"[byte & 15];
  }
  return result;
}

void VerifyFile(const fs::path& file, const std::wstring& expected) {
  if (HashFile(file) != expected) throw Error{L"File verification failed:\n" + file.wstring()};
}

void VerifyRuntime(const fs::path& engine, bool useLua) {
  VerifyFile(engine / L"d3d11.dll", L"7d8b4bcba846a1883758a085c5e1190dcc1f6235bdb9d557b03adfcd703f9764");
  std::array<wchar_t, 260> target{};
  GetPrivateProfileStringW(L"Loader", L"target", L"", target.data(), static_cast<DWORD>(target.size()),
      (engine / L"d3dx.ini").c_str());
  if (!Equal(target.data(), kGameName)) throw Error{L"The protected d3dx.ini must target AzurPromiliaJP.exe."};
  VerifyFile(engine / L"3dmloader.dll", L"21a2023095a76c9f4cc8dd4648287ebd86febf72aafc1081b6e9799f9388c674");
  if (useLua) {
    const fs::path lua = engine / L"AzurLua";
    VerifyFile(lua / L"AzurLuaBootstrap.dll", L"d77c0f20009d9dfdfe2c087ef5a0a3581276ca5ef22cd79bf7a8ceff20e10aac");
    VerifyFile(lua / L"AzurLuaHost.dll", L"711b55888ca6fe70a96b29b60d959efe54b9ca73452044d5feb46b0480a9de68");
    VerifyFile(lua / L"runtime" / L"bootstrap.lua", L"4520e28a710daca12e89996acd17a62912f8c3c0a610860a618c9f8b11fbf633");
  }
}

bool IsElevated() {
  HANDLE tokenValue = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &tokenValue)) return false;
  Handle token(tokenValue);
  TOKEN_ELEVATION elevation{};
  DWORD size = 0;
  return GetTokenInformation(token.value, TokenElevation, &elevation, sizeof(elevation), &size) &&
      elevation.TokenIsElevated;
}

void LoadBundledDll(HANDLE process, const fs::path& dll) {
  const auto bytes = (dll.native().size() + 1) * sizeof(wchar_t);
  void* buffer = VirtualAllocEx(process, nullptr, bytes, MEM_RESERVE | MEM_COMMIT, PAGE_READWRITE);
  if (!buffer) LastError(L"Allocating the loader argument failed");
  Handle thread;
  bool canFree = true;
  try {
    SIZE_T written = 0;
    if (!WriteProcessMemory(process, buffer, dll.c_str(), bytes, &written) || written != bytes) {
      LastError(L"Writing the bundled loader path failed");
    }
    const auto module = GetModuleHandleW(L"kernel32.dll");
    const auto load = module ? GetProcAddress(module, "LoadLibraryW") : nullptr;
    if (!load) LastError(L"Finding LoadLibraryW failed");
    LPTHREAD_START_ROUTINE entry = nullptr;
    static_assert(sizeof(entry) == sizeof(load));
    std::memcpy(&entry, &load, sizeof(entry));
    thread.value = CreateRemoteThread(process, nullptr, 0, entry, buffer, 0, nullptr);
    if (!thread) LastError(L"Starting the bundled loader in the game failed");
    canFree = false;
    if (WaitForSingleObject(thread.value, 30000) != WAIT_OBJECT_0) {
      throw Error{L"The game loader thread did not finish."};
    }
    canFree = true;
    DWORD result = 0;
    if (!GetExitCodeThread(thread.value, &result)) LastError(L"Reading the loader result failed");
    if (!result) throw Error{L"The game did not load the bundled DLL."};
  } catch (...) {
    if (canFree) VirtualFreeEx(process, buffer, 0, MEM_RELEASE);
    throw;
  }
  VirtualFreeEx(process, buffer, 0, MEM_RELEASE);
}

bool HasLoader(HANDLE process, const fs::path& dll) {
  std::array<HMODULE, 2048> modules{};
  DWORD needed = 0;
  if (!K32EnumProcessModules(process, modules.data(), static_cast<DWORD>(sizeof(modules)), &needed) ||
      needed == 0 || needed > sizeof(modules) || needed % sizeof(HMODULE)) {
    return false;
  }
  std::wstring buffer(32768, L'\0');
  for (size_t i = 0; i < needed / sizeof(HMODULE); ++i) {
    const DWORD length = K32GetModuleFileNameExW(process, modules[i], buffer.data(),
        static_cast<DWORD>(buffer.size()));
    if (length > 0 && length < buffer.size() &&
        Equal(buffer.substr(0, length), dll.wstring())) return true;
  }
  return false;
}

bool GameRunning() {
  Handle snapshot(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0));
  if (!snapshot) LastError(L"Checking for an existing JP game process failed");
  PROCESSENTRY32W process{};
  process.dwSize = sizeof(process);
  if (!Process32FirstW(snapshot.value, &process)) LastError(L"Reading the Windows process list failed");
  do {
    if (Equal(process.szExeFile, kGameName)) return true;
  } while (Process32NextW(snapshot.value, &process));
  if (GetLastError() != ERROR_NO_MORE_FILES) LastError(L"Reading the Windows process list failed");
  return false;
}

std::vector<wchar_t> GameEnvironment() {
  std::vector<std::wstring> variables;
  const wchar_t* names[] = {
    L"APPDATA", L"COMPUTERNAME", L"LOCALAPPDATA", L"PROGRAMDATA", L"TEMP", L"TMP",
    L"USERDOMAIN", L"USERNAME", L"USERPROFILE",
  };
  for (const auto name : names) {
    const DWORD size = GetEnvironmentVariableW(name, nullptr, 0);
    if (!size || size > 32768) continue;
    std::wstring value(size, L'\0');
    const DWORD length = GetEnvironmentVariableW(name, value.data(), size);
    if (!length || length >= size) continue;
    value.resize(length);
    variables.push_back(std::wstring(name) + L"=" + value);
  }
  std::wstring system(32768, L'\0');
  std::wstring windows(32768, L'\0');
  const UINT systemLength = GetSystemDirectoryW(system.data(), static_cast<UINT>(system.size()));
  const UINT windowsLength = GetWindowsDirectoryW(windows.data(), static_cast<UINT>(windows.size()));
  if (!systemLength || systemLength >= system.size() || !windowsLength || windowsLength >= windows.size()) {
    LastError(L"Locating Windows system libraries failed");
  }
  system.resize(systemLength);
  windows.resize(windowsLength);
  variables.push_back(L"PATH=" + system);
  variables.push_back(L"ProgramFiles=" + ProgramFiles().wstring());
  variables.push_back(L"SystemDrive=" + fs::path(windows).root_name().wstring());
  variables.push_back(L"SystemRoot=" + windows);
  variables.push_back(L"windir=" + windows);
  std::sort(variables.begin(), variables.end(), [](const std::wstring& a, const std::wstring& b) {
    return CompareStringOrdinal(a.c_str(), -1, b.c_str(), -1, TRUE) == CSTR_LESS_THAN;
  });
  std::vector<wchar_t> result;
  for (const auto& value : variables) {
    result.insert(result.end(), value.begin(), value.end());
    result.push_back(L'\0');
  }
  result.push_back(L'\0');
  return result;
}

int StartGame(const fs::path& game, const fs::path& engine, const std::wstring& gameHash, bool useLua) {
  const auto programFiles = ProgramFiles();
  RequireProtectedGamePath(game);
  RequireProtectedTree(game.parent_path());
  RequireProtectedUnder(programFiles, engine);
  RequireProtectedTree(engine);
  VerifyFile(game, gameHash);
  VerifyRuntime(engine, useLua);

  // The game and mods execute with administrator privileges in this mode.
  const auto confirmation = L"Start this protected game with administrator privileges?\n\n" +
      game.wstring() + L"\n\nMod files are read from this protected runtime:\n" + engine.wstring() +
      (useLua ? L"\n\nAzurLua is enabled. Its mods run with administrator privileges." : L"");
  if (MessageBoxW(nullptr, confirmation.c_str(), L"Azur Mod Manager — administrator launch",
      MB_OKCANCEL | MB_ICONWARNING | MB_DEFBUTTON2 | MB_SETFOREGROUND) != IDOK) return kCancelled;

  if (GameRunning()) throw Error{L"Close the Japanese game before starting another copy."};
  auto environment = GameEnvironment();
  STARTUPINFOW startup{};
  startup.cb = sizeof(startup);
  PROCESS_INFORMATION info{};
  std::wstring command = L"\"" + game.wstring() + L"\"" + kArguments;
  if (!CreateProcessW(game.c_str(), command.data(), nullptr, nullptr, FALSE,
      CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT, environment.data(), game.parent_path().c_str(), &startup, &info)) {
    LastError(L"Starting AzurPromiliaJP.exe failed");
  }
  Handle process(info.hProcess);
  Handle thread(info.hThread);
  try {
    BOOL wow64 = FALSE;
    if (!IsWow64Process(process.value, &wow64) || wow64) {
      throw Error{L"The selected process is not a verified 64-bit game process."};
    }
    const auto loader = engine / L"d3d11.dll";
    LoadBundledDll(process.value, loader);
    if (!HasLoader(process.value, loader)) throw Error{L"The bundled loader could not be confirmed in the game."};
    if (useLua) LoadBundledDll(process.value, engine / L"AzurLua" / L"AzurLuaBootstrap.dll");
  } catch (...) {
    // Match the original direct launch. A loader failure leaves the game running.
    ResumeThread(thread.value);
    throw;
  }
  if (ResumeThread(thread.value) == static_cast<DWORD>(-1)) LastError(L"Resuming the game failed");
  if (!info.dwProcessId || info.dwProcessId >= kPidMarker) throw Error{L"The game process ID could not be reported."};
  return static_cast<int>(kPidMarker | info.dwProcessId);
}

int AskWindows(const fs::path& helper, const fs::path& game, const std::wstring& hash, bool useLua) {
  const std::wstring parameters = L"--elevated \"" + game.wstring() + L"\" " + hash + (useLua ? L" lua" : L" visual");
  const auto base = helper.parent_path().wstring();
  SHELLEXECUTEINFOW launch{};
  launch.cbSize = sizeof(launch);
  launch.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC;
  launch.lpVerb = L"runas";
  launch.lpFile = helper.c_str();
  launch.lpParameters = parameters.c_str();
  launch.lpDirectory = base.c_str();
  launch.nShow = SW_HIDE;
  if (!ShellExecuteExW(&launch)) {
    if (GetLastError() == ERROR_CANCELLED) return kCancelled;
    LastError(L"Opening the Windows administrator prompt failed");
  }

  Handle elevated(launch.hProcess);
  if (!elevated || WaitForSingleObject(elevated.value, INFINITE) != WAIT_OBJECT_0) {
    LastError(L"Waiting for the protected helper failed");
  }
  DWORD status = 0;
  if (!GetExitCodeProcess(elevated.value, &status)) LastError(L"Reading the protected helper status failed");
  if (status >= kPidMarker && status < 0x80000000) return static_cast<int>(status);
  if (status == kCancelled || status == kUnprotected) return static_cast<int>(status);
  return kFailed;
}
}

int wmain(int argc, wchar_t** argv) {
  SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32);
  if (argc != 5) return kInvalidRequest;
  const std::wstring mode(argv[1]), hash(argv[3]), variant(argv[4]);
  const fs::path game = fs::path(argv[2]).lexically_normal();
  if ((mode != L"--request" && mode != L"--elevated") || !IsHash(hash) ||
      !game.is_absolute() || game.root_name().wstring().size() != 2 ||
      !Equal(game.filename().wstring(), kGameName) || game.wstring().find(L'"') != std::wstring::npos ||
      (variant != L"visual" && variant != L"lua")) return kInvalidRequest;

  try {
    const fs::path root = ProgramFiles();
    const fs::path companion = root / kCompanionFolder;
    const fs::path helper = ThisExecutable();
    // Validate location before any elevation request. The portable UI cannot supply
    // a helper override, an output filename, a DLL path, or launcher arguments.
    if (!Equal(helper.wstring(), (companion / kHelperName).wstring())) return kUnprotected;
    RequireProtectedUnder(root, helper);
    if (mode == L"--request") {
      if (IsElevated()) return kInvalidRequest;
      RequireProtectedGamePath(game);
      return AskWindows(helper, game, hash, variant == L"lua");
    }
    if (!IsElevated()) return kInvalidRequest;
    return StartGame(game, companion / L"bundle" / L"engine", hash, variant == L"lua");
  } catch (const Error& failure) {
    MessageBoxW(nullptr, failure.message.c_str(), L"Azur Mod Manager — launch stopped", MB_OK | MB_ICONERROR | MB_SETFOREGROUND);
  } catch (const fs::filesystem_error&) {
    MessageBoxW(nullptr, L"Windows could not inspect the protected launch files.",
        L"Azur Mod Manager — launch stopped", MB_OK | MB_ICONERROR | MB_SETFOREGROUND);
  }
  return kFailed;
}
