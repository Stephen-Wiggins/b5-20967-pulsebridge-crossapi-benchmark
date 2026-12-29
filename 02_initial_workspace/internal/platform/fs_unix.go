//go:build !windows

package platform

import "os"

// ReplaceFile atomically moves tmpPath over dstPath on POSIX systems.
func ReplaceFile(tmpPath, dstPath string) error {
	return os.Rename(tmpPath, dstPath)
}
