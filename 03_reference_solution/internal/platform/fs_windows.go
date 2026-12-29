//go:build windows

package platform

import "os"

// ReplaceFile replaces dstPath with tmpPath cleanly on Windows targets.
func ReplaceFile(tmpPath, dstPath string) error {
	_ = os.Remove(dstPath)
	return os.Rename(tmpPath, dstPath)
}
