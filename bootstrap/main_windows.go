package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

const (
	fileReadAttributes        = 0x0080
	fileShareRead             = 0x00000001
	fileShareWrite            = 0x00000002
	fileShareDelete           = 0x00000004
	fileFlagBackupSemantics   = 0x02000000
	openExisting              = 3
	waitObject0               = 0
	waitAbandoned             = 0x00000080
	waitTimeout               = 0x00000102
	waitFailed                = 0xFFFFFFFF
	errorAlreadyExists        = 183
	errorPipeConnected        = 535
	errorPipeListening        = 536
	errorNoData               = 232
	pipeAccessDuplex          = 0x00000003
	pipeTypeByte              = 0x00000000
	pipeReadModeByte          = 0x00000000
	pipeNowait                = 0x00000001
	pipeRejectRemoteClients   = 0x00000008
	pipeUnlimitedInstances    = 255
	sddlRevision              = 1
	maxReadinessMessageLength = 8192
)

var (
	kernel32                       = syscall.NewLazyDLL("kernel32.dll")
	advapi32                       = syscall.NewLazyDLL("advapi32.dll")
	procCreateFileW                = kernel32.NewProc("CreateFileW")
	procGetFileInformationByHandle = kernel32.NewProc("GetFileInformationByHandle")
	procCreateMutexW               = kernel32.NewProc("CreateMutexW")
	procWaitForSingleObject        = kernel32.NewProc("WaitForSingleObject")
	procReleaseMutex               = kernel32.NewProc("ReleaseMutex")
	procCreateNamedPipeW           = kernel32.NewProc("CreateNamedPipeW")
	procConnectNamedPipe           = kernel32.NewProc("ConnectNamedPipe")
	procGetNamedPipeClientPID      = kernel32.NewProc("GetNamedPipeClientProcessId")
	procDisconnectNamedPipe        = kernel32.NewProc("DisconnectNamedPipe")
	procConvertSDDL                = advapi32.NewProc("ConvertStringSecurityDescriptorToSecurityDescriptorW")
	procLocalFree                  = kernel32.NewProc("LocalFree")
	procMessageBoxW                = user32.NewProc("MessageBoxW")
	user32                         = syscall.NewLazyDLL("user32.dll")
)

type securityAttributes struct {
	length             uint32
	securityDescriptor uintptr
	inheritHandle      int32
}

type fileTime struct {
	lowDateTime  uint32
	highDateTime uint32
}

type byHandleFileInformation struct {
	fileAttributes     uint32
	creationTime       fileTime
	lastAccessTime     fileTime
	lastWriteTime      fileTime
	volumeSerialNumber uint32
	fileSizeHigh       uint32
	fileSizeLow        uint32
	numberOfLinks      uint32
	fileIndexHigh      uint32
	fileIndexLow       uint32
}

type readinessMessage struct {
	Kind           string         `json:"kind"`
	BootstrapToken string         `json:"bootstrapToken"`
	TransactionID  string         `json:"transactionId"`
	RecoveryNonce  string         `json:"recoveryNonce"`
	OwnerID        string         `json:"ownerId"`
	SignalToken    string         `json:"signalToken"`
	RunningVersion string         `json:"runningVersion"`
	Stages         map[string]any `json:"stages"`
}

type healthExpectation struct {
	TransactionID string `json:"transactionId"`
	RecoveryNonce string `json:"recoveryNonce"`
	OwnerID       string `json:"ownerId"`
	SignalToken   string `json:"signalToken"`
}

type readinessBroker struct {
	mu              sync.RWMutex
	appPID          uint32
	mode            string
	startupToken    string
	startupAccepted bool
	expectation     healthExpectation
	input           io.Writer
	delivered       bool
	outputDone      chan struct{}
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		if logPath := argument("--log=", ""); logPath != "" {
			if file, openErr := os.OpenFile(logPath, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0600); openErr == nil {
				_, _ = fmt.Fprintf(file, "%s bootstrap error: %v\n", time.Now().Format(time.RFC3339Nano), err)
				_ = file.Close()
			}
		}
		showError(err.Error())
		os.Exit(1)
	}
}

func run() error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	self, err := os.Executable()
	if err != nil {
		return fmt.Errorf("cannot locate the recovery bootstrap: %w", err)
	}
	selfDir := filepath.Dir(self)
	resources := selfDir
	installDir := filepath.Dir(selfDir)
	if strings.EqualFold(filepath.Base(self), "Classmate Companion.exe") {
		installDir = selfDir
		resources = filepath.Join(installDir, "resources")
	}
	appExecutable := filepath.Join(installDir, "Classmate Companion Runtime.exe")
	helper := filepath.Join(resources, "updater-helper", "main.cjs")
	target := filepath.Join(resources, "app.asar")
	for _, file := range []string{appExecutable, helper, target} {
		if _, err := os.Stat(file); err != nil {
			return fmt.Errorf("required recovery file is unavailable (%s): %w", file, err)
		}
	}

	mode := argument("--mode=", "startup")
	if mode != "startup" && mode != "install" {
		return fmt.Errorf("unsupported bootstrap mode %q", mode)
	}
	mutex, err := acquireInstallMutex(appExecutable)
	if err != nil {
		return fmt.Errorf("cannot acquire the installation recovery lock: %w", err)
	}
	defer mutex.release()

	token, err := randomToken()
	if err != nil {
		return fmt.Errorf("cannot create a bootstrap session token: %w", err)
	}
	args, err := helperArguments(mode, helper, target, appExecutable)
	if err != nil {
		return err
	}
	env := os.Environ()
	env = setEnvironment(env, "ELECTRON_RUN_AS_NODE", "1")
	env = setEnvironment(env, "CLASSMATE_BOOTSTRAP_LAUNCHED", "1")
	env = setEnvironment(env, "CLASSMATE_BOOTSTRAP_TOKEN", token)
	pipeToken, err := randomToken()
	if err != nil {
		return fmt.Errorf("cannot create the bootstrap authentication token: %w", err)
	}
	pipeName := fmt.Sprintf(`\\.\pipe\classmate-companion-%d-%s`, os.Getpid(), pipeToken[:16])
	env = setEnvironment(env, "CLASSMATE_BOOTSTRAP_PIPE", pipeName)
	env = setEnvironment(env, "CLASSMATE_BOOTSTRAP_PIPE_TOKEN", pipeToken)
	if hasArgument("--smoke-test") {
		env = setEnvironment(env, "CLASSMATE_SMOKE_TEST", "1")
	}

	if mode == "install" {
		healthToken, err := randomToken()
		if err != nil {
			return fmt.Errorf("cannot create the readiness token: %w", err)
		}
		env = setEnvironment(env, "CLASSMATE_UPDATE_PIPE", pipeName)
		env = setEnvironment(env, "CLASSMATE_UPDATE_SIGNAL_TOKEN", healthToken)
		return runInstallHelper(appExecutable, args, env, pipeName, pipeToken)
	}
	return runStartupHelper(appExecutable, args, env, pipeName, pipeToken)
}

func helperArguments(mode, helper, target, executable string) ([]string, error) {
	args := []string{
		helper,
		"--update-mode=" + mode,
		"--update-target=" + target,
		"--update-executable=" + executable,
	}
	if mode == "startup" {
		args = append(args, "--update-pid=0")
		for _, pair := range [][2]string{{"--result=", "--update-result="}, {"--log=", "--update-log="}} {
			if value := argument(pair[0], ""); value != "" {
				args = append(args, pair[1]+value)
			}
		}
		return args, nil
	}

	required := []string{"--pid=", "--staged=", "--sha256=", "--version=", "--previous-version="}
	values := make(map[string]string, len(required))
	for _, prefix := range required {
		value := argument(prefix, "")
		if value == "" {
			return nil, fmt.Errorf("missing required bootstrap argument %s", strings.TrimSuffix(prefix, "="))
		}
		values[prefix] = value
	}
	pid, err := strconv.Atoi(values["--pid="])
	if err != nil || pid <= 0 {
		return nil, errors.New("invalid application process ID")
	}
	args = append(args,
		"--update-pid="+values["--pid="],
		"--update-staged="+values["--staged="],
		"--update-sha256="+values["--sha256="],
		"--update-version="+values["--version="],
		"--update-previous-version="+values["--previous-version="],
	)
	for _, pair := range [][2]string{{"--result=", "--update-result="}, {"--log=", "--update-log="}} {
		if value := argument(pair[0], ""); value != "" {
			args = append(args, pair[1]+value)
		}
	}
	return args, nil
}

func runStartupHelper(executable string, args, env []string, pipeName, pipeToken string) error {
	command := exec.Command(executable, args...)
	command.Env = env
	command.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	stdout, stdoutWriter := io.Pipe()
	command.Stdout = stdoutWriter
	if err := command.Start(); err != nil {
		return fmt.Errorf("cannot start pre-load recovery: %w", err)
	}
	outputDone := make(chan struct{})
	broker := &readinessBroker{mode: "startup", startupToken: pipeToken, outputDone: outputDone}
	go broker.readHelperOutput(stdout)
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	pipeErrors := make(chan error, 1)
	go func() { pipeErrors <- broker.serve(ctx, pipeName) }()
	processDone := make(chan error, 1)
	go func() {
		waitErr := command.Wait()
		_ = stdoutWriter.Close()
		<-outputDone
		processDone <- waitErr
	}()

	for processDone != nil {
		select {
		case pipeErr := <-pipeErrors:
			if pipeErr != nil {
				return fmt.Errorf("pre-load recovery authentication failed: %w", pipeErr)
			}
			if hasArgument("--smoke-test") && processDone != nil {
				select {
				case processErr := <-processDone:
					if processErr != nil {
						return fmt.Errorf("packaged application smoke test failed: %w", processErr)
					}
				case <-ctx.Done():
					return errors.New("packaged application smoke test timed out")
				}
			}
			return nil
		case processErr := <-processDone:
			processDone = nil
			if processErr != nil {
				return fmt.Errorf("pre-load recovery failed; transaction evidence was preserved: %w", processErr)
			}
		case <-ctx.Done():
			return errors.New("pre-load recovery did not authenticate the application in time")
		}
	}
	select {
	case pipeErr := <-pipeErrors:
		if pipeErr != nil {
			return fmt.Errorf("pre-load recovery authentication failed: %w", pipeErr)
		}
		return nil
	case <-ctx.Done():
		return errors.New("pre-load recovery did not authenticate the application in time")
	}
}

func runInstallHelper(executable string, args, env []string, pipeName, pipeToken string) error {
	command := exec.Command(executable, args...)
	command.Env = env
	command.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	stdin, err := command.StdinPipe()
	if err != nil {
		return fmt.Errorf("cannot establish the helper readiness channel: %w", err)
	}
	stdout, stdoutWriter := io.Pipe()
	command.Stdout = stdoutWriter
	command.Stderr = os.Stderr
	if err := command.Start(); err != nil {
		return fmt.Errorf("cannot start the update helper: %w", err)
	}

	outputDone := make(chan struct{})
	broker := &readinessBroker{
		input: stdin, mode: "install", startupToken: pipeToken, outputDone: outputDone,
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go broker.readHelperOutput(stdout)
	pipeErrors := make(chan error, 1)
	go func() {
		pipeErrors <- broker.serve(ctx, pipeName)
	}()
	runErr := command.Wait()
	_ = stdoutWriter.Close()
	<-outputDone
	_ = stdin.Close()
	if !broker.hasLaunchAccepted() {
		deadline := time.Now().Add(15 * time.Second)
		for time.Now().Before(deadline) && !broker.hasLaunchAccepted() {
			time.Sleep(25 * time.Millisecond)
		}
	}
	cancel()
	if runErr != nil {
		return fmt.Errorf("update or recovery helper failed: %w", runErr)
	}
	if !broker.hasLaunchAccepted() {
		return errors.New("the application did not authenticate its bootstrap launch")
	}
	select {
	case pipeErr := <-pipeErrors:
		if pipeErr != nil && !errors.Is(pipeErr, context.Canceled) {
			return fmt.Errorf("readiness broker failed: %w", pipeErr)
		}
	default:
	}
	return nil
}

func (broker *readinessBroker) hasLaunchAccepted() bool {
	broker.mu.RLock()
	defer broker.mu.RUnlock()
	return broker.startupAccepted
}

func (broker *readinessBroker) readHelperOutput(reader io.Reader) {
	if broker.outputDone != nil {
		defer close(broker.outputDone)
	}
	scanner := bufio.NewScanner(reader)
	scanner.Buffer(make([]byte, 4096), maxReadinessMessageLength)
	for scanner.Scan() {
		line := scanner.Text()
		switch {
		case strings.HasPrefix(line, "CLASSMATE_APP_PID="):
			pid, err := strconv.ParseUint(strings.TrimPrefix(line, "CLASSMATE_APP_PID="), 10, 32)
			if err == nil && pid > 0 {
				broker.mu.Lock()
				if broker.appPID != uint32(pid) {
					broker.startupAccepted = false
				}
				broker.appPID = uint32(pid)
				broker.mu.Unlock()
			}
		case strings.HasPrefix(line, "CLASSMATE_HEALTH_EXPECTED="):
			var expected healthExpectation
			if json.Unmarshal([]byte(strings.TrimPrefix(line, "CLASSMATE_HEALTH_EXPECTED=")), &expected) == nil {
				broker.mu.Lock()
				broker.expectation = expected
				broker.mu.Unlock()
			}
		}
	}
}

func (broker *readinessBroker) serve(ctx context.Context, pipeName string) error {
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		default:
		}
		handle, err := createProtectedPipe(pipeName)
		if err != nil {
			return err
		}
		connected, err := connectPipe(ctx, handle)
		if err == nil && connected {
			_ = broker.handleClient(ctx, handle)
			_, _, _ = procDisconnectNamedPipe.Call(uintptr(handle))
		}
		_ = syscall.CloseHandle(handle)
		broker.mu.RLock()
		complete := broker.mode == "startup" && broker.startupAccepted
		broker.mu.RUnlock()
		if complete {
			return nil
		}
		if err != nil && !errors.Is(err, context.Canceled) {
			return err
		}
	}
}

func (broker *readinessBroker) handleClient(ctx context.Context, handle syscall.Handle) error {
	var clientPID uint32
	ok, _, err := procGetNamedPipeClientPID.Call(uintptr(handle), uintptr(unsafe.Pointer(&clientPID)))
	if ok == 0 {
		return syscallError("GetNamedPipeClientProcessId", err)
	}

	deadline := time.Now().Add(5 * time.Second)
	payload := make([]byte, 0, 1024)
	buffer := make([]byte, 1024)
	for time.Now().Before(deadline) && len(payload) <= maxReadinessMessageLength {
		select {
		case <-ctx.Done():
			return ctx.Err()
		default:
		}
		var read uint32
		err := syscall.ReadFile(handle, buffer, &read, nil)
		if err != nil && !errors.Is(err, syscall.Errno(errorNoData)) {
			return err
		}
		if read == 0 {
			time.Sleep(15 * time.Millisecond)
			continue
		}
		payload = append(payload, buffer[:read]...)
		if newline := strings.IndexByte(string(payload), '\n'); newline >= 0 {
			var message readinessMessage
			if json.Unmarshal(payload[:newline], &message) != nil || !broker.accept(clientPID, message) {
				_ = writePipe(handle, "rejected\n")
				return nil
			}
			encoded, err := json.Marshal(message)
			if err != nil {
				_ = writePipe(handle, "rejected\n")
				return nil
			}
			if message.Kind == "health" {
				if broker.input == nil {
					_ = writePipe(handle, "rejected\n")
					return nil
				}
				if _, err := broker.input.Write(append(encoded, '\n')); err != nil {
					_ = writePipe(handle, "rejected\n")
					return err
				}
			}
			return writePipe(handle, "accepted\n")
		}
	}
	_ = writePipe(handle, "rejected\n")
	return nil
}

func (broker *readinessBroker) accept(clientPID uint32, message readinessMessage) bool {
	broker.mu.Lock()
	defer broker.mu.Unlock()
	if broker.appPID == 0 || broker.appPID != clientPID {
		return false
	}
	if message.Kind == "launch" {
		if broker.startupAccepted ||
			subtle.ConstantTimeCompare([]byte(message.BootstrapToken), []byte(broker.startupToken)) != 1 {
			return false
		}
		broker.startupAccepted = true
		return true
	}
	if message.Kind != "health" || broker.mode != "install" || !broker.startupAccepted || broker.delivered {
		return false
	}
	expected := broker.expectation
	if expected.TransactionID == "" || expected.RecoveryNonce == "" || expected.OwnerID == "" {
		return false
	}
	if message.TransactionID != expected.TransactionID ||
		message.RecoveryNonce != expected.RecoveryNonce ||
		message.OwnerID != expected.OwnerID ||
		subtle.ConstantTimeCompare([]byte(message.SignalToken), []byte(expected.SignalToken)) != 1 ||
		message.RunningVersion == "" ||
		message.Stages == nil {
		return false
	}
	broker.delivered = true
	return true
}

func createProtectedPipe(name string) (syscall.Handle, error) {
	descriptor, err := securityDescriptor()
	if err != nil {
		return syscall.InvalidHandle, err
	}
	defer procLocalFree.Call(descriptor)
	attributes := securityAttributes{
		length:             uint32(unsafe.Sizeof(securityAttributes{})),
		securityDescriptor: descriptor,
	}
	namePointer, err := syscall.UTF16PtrFromString(name)
	if err != nil {
		return syscall.InvalidHandle, err
	}
	mode := uintptr(pipeTypeByte | pipeReadModeByte | pipeNowait | pipeRejectRemoteClients)
	handle, _, callErr := procCreateNamedPipeW.Call(
		uintptr(unsafe.Pointer(namePointer)),
		uintptr(pipeAccessDuplex),
		mode,
		uintptr(pipeUnlimitedInstances),
		uintptr(maxReadinessMessageLength),
		uintptr(maxReadinessMessageLength),
		uintptr(0),
		uintptr(unsafe.Pointer(&attributes)),
	)
	runtimeKeepAlive(namePointer, &attributes)
	if handle == uintptr(syscall.InvalidHandle) {
		return syscall.InvalidHandle, syscallError("CreateNamedPipeW", callErr)
	}
	return syscall.Handle(handle), nil
}

func connectPipe(ctx context.Context, handle syscall.Handle) (bool, error) {
	for {
		select {
		case <-ctx.Done():
			return false, ctx.Err()
		default:
		}
		connected, _, err := procConnectNamedPipe.Call(uintptr(handle), 0)
		if connected != 0 || errors.Is(err, syscall.Errno(errorPipeConnected)) {
			return true, nil
		}
		if errors.Is(err, syscall.Errno(errorPipeListening)) {
			time.Sleep(15 * time.Millisecond)
			continue
		}
		return false, syscallError("ConnectNamedPipe", err)
	}
}

func writePipe(handle syscall.Handle, text string) error {
	data := []byte(text)
	var written uint32
	if err := syscall.WriteFile(handle, data, &written, nil); err != nil {
		return err
	}
	if int(written) != len(data) {
		return io.ErrShortWrite
	}
	return nil
}

func securityDescriptor() (uintptr, error) {
	sddl, err := syscall.UTF16PtrFromString("D:P(A;;GA;;;OW)")
	if err != nil {
		return 0, err
	}
	var descriptor uintptr
	var descriptorSize uint32
	ok, _, callErr := procConvertSDDL.Call(
		uintptr(unsafe.Pointer(sddl)),
		uintptr(sddlRevision),
		uintptr(unsafe.Pointer(&descriptor)),
		uintptr(unsafe.Pointer(&descriptorSize)),
	)
	runtimeKeepAlive(sddl, &descriptor, &descriptorSize)
	if ok == 0 {
		return 0, syscallError("ConvertStringSecurityDescriptorToSecurityDescriptorW", callErr)
	}
	return descriptor, nil
}

func acquireInstallMutex(executable string) (*installMutex, error) {
	identity, err := fileIdentity(executable)
	if err != nil {
		return nil, err
	}
	name, err := syscall.UTF16PtrFromString(`Global\SoftwareArmy.ClassmateCompanion.` + identity)
	if err != nil {
		return nil, err
	}
	descriptor, err := securityDescriptor()
	if err != nil {
		return nil, err
	}
	defer procLocalFree.Call(descriptor)
	attributes := securityAttributes{
		length:             uint32(unsafe.Sizeof(securityAttributes{})),
		securityDescriptor: descriptor,
	}
	handle, _, callErr := procCreateMutexW.Call(
		uintptr(unsafe.Pointer(&attributes)),
		0,
		uintptr(unsafe.Pointer(name)),
	)
	runtimeKeepAlive(name, &attributes)
	if handle == 0 {
		return nil, syscallError("CreateMutexW", callErr)
	}
	wait, _, waitErr := procWaitForSingleObject.Call(handle, 180000)
	switch wait {
	case waitObject0, waitAbandoned:
		return &installMutex{handle: syscall.Handle(handle)}, nil
	case waitTimeout:
		_ = syscall.CloseHandle(syscall.Handle(handle))
		return nil, errors.New("another update or recovery operation is still active")
	case waitFailed:
		_ = syscall.CloseHandle(syscall.Handle(handle))
		return nil, syscallError("WaitForSingleObject", waitErr)
	default:
		_ = syscall.CloseHandle(syscall.Handle(handle))
		return nil, fmt.Errorf("unexpected mutex wait result 0x%x", wait)
	}
}

type installMutex struct {
	handle syscall.Handle
}

func (mutex *installMutex) release() {
	if mutex == nil || mutex.handle == 0 {
		return
	}
	_, _, _ = procReleaseMutex.Call(uintptr(mutex.handle))
	_ = syscall.CloseHandle(mutex.handle)
	mutex.handle = 0
}

func fileIdentity(file string) (string, error) {
	pointer, err := syscall.UTF16PtrFromString(filepath.Dir(file))
	if err != nil {
		return "", err
	}
	handle, _, callErr := procCreateFileW.Call(
		uintptr(unsafe.Pointer(pointer)),
		uintptr(fileReadAttributes),
		uintptr(fileShareRead|fileShareWrite|fileShareDelete),
		0,
		uintptr(openExisting),
		uintptr(fileFlagBackupSemantics),
		0,
	)
	runtimeKeepAlive(pointer)
	if handle == uintptr(syscall.InvalidHandle) {
		return "", syscallError("CreateFileW", callErr)
	}
	defer syscall.CloseHandle(syscall.Handle(handle))
	var info byHandleFileInformation
	ok, _, callErr := procGetFileInformationByHandle.Call(
		handle,
		uintptr(unsafe.Pointer(&info)),
	)
	if ok == 0 {
		return "", syscallError("GetFileInformationByHandle", callErr)
	}
	identity := fmt.Sprintf("%08x-%08x%08x", info.volumeSerialNumber, info.fileIndexHigh, info.fileIndexLow)
	hash := sha256.Sum256([]byte(strings.ToLower(identity)))
	return hex.EncodeToString(hash[:]), nil
}

func randomToken() (string, error) {
	data := make([]byte, 32)
	if _, err := rand.Read(data); err != nil {
		return "", err
	}
	return hex.EncodeToString(data), nil
}

func argument(prefix, fallback string) string {
	for _, value := range os.Args[1:] {
		if strings.HasPrefix(value, prefix) {
			return strings.TrimPrefix(value, prefix)
		}
	}
	return fallback
}

func hasArgument(value string) bool {
	for _, arg := range os.Args[1:] {
		if arg == value {
			return true
		}
	}
	return false
}

func setEnvironment(env []string, key, value string) []string {
	prefix := strings.ToUpper(key) + "="
	filtered := env[:0]
	for _, entry := range env {
		if !strings.HasPrefix(strings.ToUpper(entry), prefix) {
			filtered = append(filtered, entry)
		}
	}
	return append(filtered, key+"="+value)
}

func syscallError(operation string, err error) error {
	if errno, ok := err.(syscall.Errno); ok && errno == 0 {
		return fmt.Errorf("%s failed", operation)
	}
	return fmt.Errorf("%s failed: %w", operation, err)
}

func showError(message string) {
	title, _ := syscall.UTF16PtrFromString("Classmate Companion Recovery")
	text, _ := syscall.UTF16PtrFromString(message)
	_, _, _ = procMessageBoxW.Call(0, uintptr(unsafe.Pointer(text)), uintptr(unsafe.Pointer(title)), 0x10)
}

func runtimeKeepAlive(values ...any) {
	for _, value := range values {
		runtime.KeepAlive(value)
	}
}
