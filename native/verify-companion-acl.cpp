#define wmain CompanionEntry
#include "azur-elevated.cpp"
#undef wmain
#include <iostream>

int wmain() {
  try {
    const auto root = ProgramFiles();
    RequireProtectedUnder(root, root);
    RequireProtectedGamePath(root);
    const auto scratch = fs::temp_directory_path() / L"azur-companion-writable-fixture";
    fs::create_directory(scratch);
    const bool accepted = Protected(scratch);
    fs::remove(scratch);
    if (accepted) {
      std::wcerr << L"A user-writable temporary folder was accepted.\n";
      return 2;
    }
    std::wcout << L"Program Files is accepted and a writable temporary folder is rejected.\n";
    return 0;
  } catch (const Error& error) {
    std::wcerr << error.message << L"\n";
    return 3;
  }
}
