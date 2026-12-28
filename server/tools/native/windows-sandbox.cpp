// Build: cl /nologo /EHsc /std:c++17 /DUNICODE /D_UNICODE windows-sandbox.cpp /link advapi32.lib userenv.lib
// Internal launcher: work-directory managed-tool-root executable [arguments...]
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <tlhelp32.h>
#include <userenv.h>
#include <sddl.h>
#include <aclapi.h>
#include <string>
#include <vector>
#include <iostream>
#include <fstream>
#include <algorithm>
#include <cwctype>
#include <filesystem>

struct Handle { HANDLE value = nullptr; ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); } };
static std::wstring quote(const std::wstring& value) {
  std::wstring out = L"\""; unsigned slashes = 0;
  for (wchar_t c : value) {
    if (c == L'\\') { ++slashes; continue; }
    if (c == L'\"') { out.append(slashes * 2 + 1, L'\\'); out += c; slashes = 0; continue; }
    out.append(slashes, L'\\'); slashes = 0; out += c;
  }
  out.append(slashes * 2, L'\\'); return out + L'\"';
}
static std::wstring fullPath(const std::wstring& path) {
  std::vector<wchar_t> buffer(32768);
  DWORD count = GetFullPathNameW(path.c_str(), static_cast<DWORD>(buffer.size()), buffer.data(), nullptr);
  if (!count || count >= buffer.size()) throw 1;
  return std::wstring(buffer.data(), count);
}
static bool within(std::wstring path, std::wstring root) {
  std::transform(path.begin(), path.end(), path.begin(), ::towlower);
  std::transform(root.begin(), root.end(), root.begin(), ::towlower);
  if (!root.empty() && root.back() != L'\\') root += L'\\';
  return path.compare(0, root.size(), root) == 0;
}
static bool acl(const std::wstring& path, PSID sid, DWORD rights, ACCESS_MODE mode) {
  PACL oldAcl = nullptr, nextAcl = nullptr; PSECURITY_DESCRIPTOR descriptor = nullptr;
  if (GetNamedSecurityInfoW(path.c_str(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr, nullptr, &oldAcl, nullptr, &descriptor) != ERROR_SUCCESS) return false;
  EXPLICIT_ACCESSW entry{}; entry.grfAccessPermissions = rights; entry.grfAccessMode = mode;
  entry.grfInheritance = SUB_CONTAINERS_AND_OBJECTS_INHERIT;
  entry.Trustee.TrusteeForm = TRUSTEE_IS_SID; entry.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN; entry.Trustee.ptstrName = static_cast<LPWSTR>(sid);
  DWORD result = SetEntriesInAclW(1, &entry, oldAcl, &nextAcl);
  if (result == ERROR_SUCCESS) result = SetNamedSecurityInfoW(const_cast<LPWSTR>(path.c_str()), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr, nullptr, nextAcl, nullptr);
  if (nextAcl) LocalFree(nextAcl); if (descriptor) LocalFree(descriptor);
  return result == ERROR_SUCCESS;
}
struct Profile {
  std::wstring name, work, root; PSID sid = nullptr;
  ~Profile() { if (sid) { acl(work, sid, 0, REVOKE_ACCESS); acl(root, sid, 0, REVOKE_ACCESS); FreeSid(sid); } if (!name.empty()) DeleteAppContainerProfile(name.c_str()); }
};
static HANDLE parentProcess() {
  Handle snapshot; snapshot.value = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snapshot.value == INVALID_HANDLE_VALUE) return nullptr;
  PROCESSENTRY32W entry{}; entry.dwSize = sizeof(entry);
  if (!Process32FirstW(snapshot.value, &entry)) return nullptr;
  do {
    if (entry.th32ProcessID != GetCurrentProcessId()) continue;
    HANDLE parent = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, entry.th32ParentProcessID);
    if (!parent) return nullptr;
    FILETIME parentCreated{}, childCreated{}, exitTime{}, kernel{}, user{};
    if (!GetProcessTimes(parent, &parentCreated, &exitTime, &kernel, &user) ||
        !GetProcessTimes(GetCurrentProcess(), &childCreated, &exitTime, &kernel, &user) ||
        CompareFileTime(&parentCreated, &childCreated) > 0) { CloseHandle(parent); return nullptr; }
    return parent;
  } while (Process32NextW(snapshot.value, &entry));
  return nullptr;
}
int wmain(int argc, wchar_t** argv) {
  if (argc == 2 && std::wstring(argv[1]) == L"--probe") {
    Profile profile; profile.name = L"VibeReading.Probe." + std::to_wstring(GetCurrentProcessId()) + L"." + std::to_wstring(GetTickCount64());
    return SUCCEEDED(CreateAppContainerProfile(profile.name.c_str(), L"VibeReading sandbox probe", L"Capability probe", nullptr, 0, &profile.sid)) ? 0 : 1;
  }
  const bool binaryPipes = argc > 1 && std::wstring(argv[1]) == L"--binary-pipes";
  const int first = binaryPipes ? 2 : 1;
  if (argc < first + 3) return 2;
  try {
    Handle parent; parent.value = parentProcess(); if (!parent.value) return 17;
    Profile profile; profile.work = fullPath(argv[first]); profile.root = fullPath(argv[first + 1]);
    const std::wstring executable = fullPath(argv[first + 2]);
    if (!within(executable, profile.root) || within(profile.root, profile.work) || within(profile.work, profile.root)) return 3;
    profile.name = L"VibeReading.Document." + std::to_wstring(GetCurrentProcessId()) + L"." + std::to_wstring(GetTickCount64());
    if (FAILED(CreateAppContainerProfile(profile.name.c_str(), L"VibeReading document conversion", L"Isolated document task", nullptr, 0, &profile.sid))) return 4;
    if (!acl(profile.root, profile.sid, FILE_GENERIC_READ | FILE_GENERIC_EXECUTE, GRANT_ACCESS) || !acl(profile.work, profile.sid, FILE_ALL_ACCESS, GRANT_ACCESS)) return 5;
    Handle job; job.value = CreateJobObjectW(nullptr, nullptr); if (!job.value) return 6;
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_JOB_MEMORY | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
    limits.JobMemoryLimit = static_cast<SIZE_T>(2) * 1024 * 1024 * 1024; limits.BasicLimitInformation.ActiveProcessLimit = 12;
    if (!SetInformationJobObject(job.value, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) return 7;
    SIZE_T bytes = 0; InitializeProcThreadAttributeList(nullptr, 2, 0, &bytes);
    std::vector<BYTE> attributes(bytes); auto list = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attributes.data());
    if (!InitializeProcThreadAttributeList(list, 2, 0, &bytes)) return 8;
    struct AttributeCleanup { LPPROC_THREAD_ATTRIBUTE_LIST value; ~AttributeCleanup() { DeleteProcThreadAttributeList(value); } } cleanup{list};
    SECURITY_CAPABILITIES capabilities{}; capabilities.AppContainerSid = profile.sid;
    if (!UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &capabilities, sizeof(capabilities), nullptr, nullptr)) return 9;
    SECURITY_ATTRIBUTES security{sizeof(security), nullptr, TRUE}; Handle log;
    const std::wstring logPath = profile.work + L"\\sandbox-output.log";
    Handle binaryOutput, binaryError;
    if (binaryPipes) {
      if (!DuplicateHandle(GetCurrentProcess(), GetStdHandle(STD_OUTPUT_HANDLE), GetCurrentProcess(), &binaryOutput.value, 0, TRUE, DUPLICATE_SAME_ACCESS) ||
          !DuplicateHandle(GetCurrentProcess(), GetStdHandle(STD_ERROR_HANDLE), GetCurrentProcess(), &binaryError.value, 0, TRUE, DUPLICATE_SAME_ACCESS)) return 10;
    } else log.value = CreateFileW(logPath.c_str(), GENERIC_WRITE, FILE_SHARE_READ, &security, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    Handle input; input.value = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &security, OPEN_EXISTING, 0, nullptr);
    if (log.value == INVALID_HANDLE_VALUE || input.value == INVALID_HANDLE_VALUE) return 10;
    HANDLE outputHandle = binaryPipes ? binaryOutput.value : log.value;
    HANDLE errorHandle = binaryPipes ? binaryError.value : log.value;
    std::vector<HANDLE> handles = {outputHandle, input.value};
    if (binaryPipes) handles.push_back(errorHandle);
    if (!UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles.data(), handles.size() * sizeof(HANDLE), nullptr, nullptr)) return 11;
    STARTUPINFOEXW startup{}; startup.StartupInfo.cb = sizeof(startup); startup.lpAttributeList = list;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES; startup.StartupInfo.hStdOutput = outputHandle; startup.StartupInfo.hStdError = errorHandle; startup.StartupInfo.hStdInput = input.value;
    std::wstring command = quote(executable); for (int i = first + 3; i < argc; ++i) command += L" " + quote(argv[i]);
    PROCESS_INFORMATION process{};
    if (!CreateProcessW(executable.c_str(), command.data(), nullptr, nullptr, TRUE, EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_NO_WINDOW, nullptr, profile.work.c_str(), &startup.StartupInfo, &process)) return 12;
    Handle child{process.hProcess}, thread{process.hThread};
    if (!AssignProcessToJobObject(job.value, child.value)) { TerminateProcess(child.value, 13); return 13; }
    ResumeThread(thread.value);
    HANDLE lifetime[] = {child.value, parent.value};
    // A Rust/Node crash on Windows cannot otherwise run async cleanup. The job
    // belongs to this helper, so watch the actual parent handle as well.
    if (WaitForMultipleObjects(2, lifetime, FALSE, 120000) != WAIT_OBJECT_0) { TerminateJobObject(job.value, 14); WaitForSingleObject(child.value, 10000); return 14; }
    DWORD exitCode = 1; GetExitCodeProcess(child.value, &exitCode);
    // The entire process tree stops before changing ACLs or reading output.
    TerminateJobObject(job.value, exitCode);
    if (binaryPipes) return exitCode == 0 ? 0 : 15;
    CloseHandle(log.value); log.value = nullptr;
    std::ifstream output(std::filesystem::path(logPath), std::ios::binary); std::vector<char> text(256 * 1024); output.read(text.data(), text.size());
    std::cout.write(text.data(), output.gcount());
    return exitCode == 0 ? 0 : 15;
  } catch (...) { return 16; }
}
