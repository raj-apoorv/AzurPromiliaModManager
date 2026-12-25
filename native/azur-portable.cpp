#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <bcrypt.h>
#include <shellapi.h>
#include <tlhelp32.h>

#include <array>
#include <cstring>
#include <filesystem>
#include <stdexcept>
#include <string>
#include <vector>

namespace fs = std::filesystem;

namespace {
constexpr wchar_t kHelperName[] = L"AzurPortableLaunch.exe";
constexpr wchar_t kGameName[] = L"AzurPromiliaJP.exe";
constexpr wchar_t kArguments[] = L" -dx11 -start=azurpromilia_launcher";
constexpr DWORD kPidMarker = 0x40000000;
constexpr int kInvalidRequest = 2;
constexpr int kFailed = 3;
constexpr int kCancelled = 4;
constexpr int kInvalidLocation = 5;

struct Handle {
  HANDLE value = nullptr;
  ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
  Handle() = default;
  explicit Handle(HANDLE h) : value(h) {}
  Handle(const Handle&) = delete;
  Handle& operator=(const Handle&) = delete;
  explicit operator bool() const { return value && value != INVALID_HANDLE_VALUE; }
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

fs::path ThisExecutable() {
  std::wstring buf(32768, L'\0');
  const DWORD length = GetModuleFileNameW(nullptr, buf.data(), static_cast<DWORD>(buf.size()));
  if (!length || length >= buf.size()) LastError(L"Reading the helper path failed");
  buf.resize(length);
  return buf;
}

Handle LockLocalFile(const fs::path& file) {
  Handle handle(CreateFileW(file.c_str(), GENERIC_READ | FILE_READ_ATTRIBUTES, FILE_SHARE_READ, nullptr,
      OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
  BY_HANDLE_FILE_INFORMATION info{};
  if (!handle || !GetFileInformationByHandle(handle.value, &info) || info.nNumberOfLinks != 1 ||
      (info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY))) {
    throw Error{L"Expected a regular local file:\n" + file.wstring()};
  }

  // Compare Windows' opened-file name with the supplied absolute path. A junction,
  // symlink, device alias, or substituted drive cannot redirect launch inputs.
  std::wstring actual(32768, L'\0');
  const auto length = GetFinalPathNameByHandleW(handle.value, actual.data(),
      static_cast<DWORD>(actual.size()), FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  if (!length || length >= actual.size()) LastError(L"Reading the local file path failed");
  actual.resize(length);
  const std::wstring dosPrefix{L'\\', L'\\', L'?', L'\\'};
  if (actual.rfind(dosPrefix, 0) != 0 || !Equal(actual.substr(dosPrefix.size()), file.wstring())) {
    throw Error{L"The launch file resolves to a different path:\n" + file.wstring()};
  }
  const HANDLE result = handle.value;
  handle.value = nullptr;
  return Handle(result);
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
  const auto lease = LockLocalFile(file);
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

int StartGame(const fs::path& game, const fs::path& engine, const std::wstring& gameHash, bool useLua) {
  const auto gameLease = LockLocalFile(game);
  const auto loaderLease = LockLocalFile(engine / L"d3d11.dll");
  LockLocalFile(engine / L"d3dx.ini");
  VerifyFile(game, gameHash);
  VerifyRuntime(engine, useLua);

  if (GameRunning()) throw Error{L"Close the Japanese game before starting another copy."};
  STARTUPINFOW startup{};
  startup.cb = sizeof(startup);
  PROCESS_INFORMATION info{};
  std::wstring command = L"\"" + game.wstring() + L"\"" + kArguments;
  if (!CreateProcessW(game.c_str(), command.data(), nullptr, nullptr, FALSE,
      CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT, nullptr, game.parent_path().c_str(), &startup, &info)) {
    LastError(L"Starting AzurPromiliaJP.exe failed");
  }
  Handle process(info.hProcess);
  Handle thread(info.hThread);
  std::wstring luaFailure;
  try {
    BOOL wow64 = FALSE;
    if (!IsWow64Process(process.value, &wow64) || wow64) {
      throw Error{L"The selected process is not a verified 64-bit game process."};
    }
    LoadBundledDll(process.value, engine / L"d3d11.dll");
    if (useLua) {
      try {
        LoadBundledDll(process.value, engine / L"AzurLua" / L"AzurLuaBootstrap.dll");
      } catch (const Error& failure) {
        luaFailure = failure.message;
      }
    }
  } catch (...) {
    // Match the original direct launch. A loader failure leaves the game running.
    ResumeThread(thread.value);
    throw;
  }
  if (ResumeThread(thread.value) == static_cast<DWORD>(-1)) LastError(L"Resuming the game failed");
  if (!luaFailure.empty()) {
    MessageBoxW(nullptr, luaFailure.c_str(), L"AzurLua could not load", MB_OK | MB_ICONWARNING);
  }
  if (!info.dwProcessId || info.dwProcessId >= kPidMarker) throw Error{L"The game process ID could not be reported."};
  return static_cast<int>(kPidMarker | info.dwProcessId);
}

int AskWindows(const fs::path& helper, const fs::path& game, const std::wstring& hash, bool useLua) {
  const std::wstring parameters = L"--elevated \"" + game.wstring() + L"\" " + hash + (useLua ? L" lua" : L" visual");
  const auto base = helper.parent_path().wstring();
  const HRESULT com = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
  if (FAILED(com)) throw Error{L"Could not initialize the Windows launch service."};
  struct ComScope { ~ComScope() { CoUninitialize(); } } comScope;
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
    LastError(L"Waiting for the portable helper failed");
  }
  DWORD status = 0;
  if (!GetExitCodeProcess(elevated.value, &status)) LastError(L"Reading the portable helper status failed");
  if (status >= kPidMarker && status < 0x80000000) return static_cast<int>(status);
  if (status == kCancelled || status == kInvalidLocation) return static_cast<int>(status);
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
    const fs::path helper = ThisExecutable();
    if (!Equal(helper.filename().wstring(), kHelperName)) return kInvalidLocation;
    const auto helperLease = LockLocalFile(helper);
    const auto root = helper.parent_path();
    if (GetFileAttributesW((root / L"AzurModManager.exe").c_str()) == INVALID_FILE_ATTRIBUTES) return kInvalidLocation;
    const auto managerLease = LockLocalFile(root / L"AzurModManager.exe");
    if (mode == L"--request") {
      if (IsElevated()) return kInvalidRequest;
      const auto gameLease = LockLocalFile(game);
      return AskWindows(helper, game, hash, variant == L"lua");
    }
    if (!IsElevated()) return kInvalidRequest;
    return StartGame(game, root / L"resources" / L"bundle" / L"engine", hash, variant == L"lua");
  } catch (const Error& failure) {
    MessageBoxW(nullptr, failure.message.c_str(), L"Azur Mod Manager — launch stopped", MB_OK | MB_ICONERROR | MB_SETFOREGROUND);
  } catch (const fs::filesystem_error&) {
    MessageBoxW(nullptr, L"Windows could not inspect the portable launch files.",
        L"Azur Mod Manager — launch stopped", MB_OK | MB_ICONERROR | MB_SETFOREGROUND);
  }
  return kFailed;
}
