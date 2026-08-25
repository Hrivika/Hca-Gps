package com.hrivika.hcagps;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Unpacking an update bundle.
 *
 * Kept free of Android types so it can be run and tested directly, and because
 * the one thing it must never do — write outside the folder it was given — is
 * worth being able to prove rather than assume.
 */
final class Archive {

    private Archive() {
    }

    /** Why an unpack failed, for the log. Null means it worked. */
    static String unzip(File archive, File target) {
        ZipInputStream zip = null;
        try {
            if (!target.exists() && !target.mkdirs()) {
                return "could not create " + target;
            }
            String root = target.getCanonicalPath() + File.separator;
            zip = new ZipInputStream(new BufferedInputStream(new FileInputStream(archive)));

            ZipEntry entry;
            while ((entry = zip.getNextEntry()) != null) {
                File out = new File(target, entry.getName());
                // An archive can name its way out of the folder it is unpacked
                // into. Refuse the whole bundle rather than the entry.
                if (!out.getCanonicalPath().startsWith(root)) {
                    return "entry outside the bundle: " + entry.getName();
                }
                if (entry.isDirectory()) {
                    out.mkdirs();
                    continue;
                }
                File parent = out.getParentFile();
                if (parent != null) {
                    parent.mkdirs();
                }
                OutputStream stream = new FileOutputStream(out);
                try {
                    byte[] buffer = new byte[16384];
                    int read;
                    while ((read = zip.read(buffer)) != -1) {
                        stream.write(buffer, 0, read);
                    }
                } finally {
                    close(stream);
                }
                zip.closeEntry();
            }
            return null;
        } catch (Exception e) {
            return e.getMessage() == null ? e.toString() : e.getMessage();
        } finally {
            close(zip);
        }
    }

    static void deleteRecursively(File file) {
        if (file == null || !file.exists()) {
            return;
        }
        if (file.isDirectory()) {
            File[] children = file.listFiles();
            if (children != null) {
                for (File child : children) {
                    deleteRecursively(child);
                }
            }
        }
        file.delete();
    }

    private static void close(java.io.Closeable closeable) {
        if (closeable == null) {
            return;
        }
        try {
            closeable.close();
        } catch (IOException ignored) {
            // Nothing useful to do.
        }
    }
}
