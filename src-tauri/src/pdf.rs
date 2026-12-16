//! PDF 导出：WKWebView `createPDFWithConfiguration:` 逐页切片，再合成为 A4 文档
//! （本机 NSPrintOperation 打印子系统不可用，见原型验证结论）

use std::ffi::{CStr, CString};

use objc::runtime::Object;
use objc::{class, msg_send, sel, sel_impl};

#[repr(C)]
#[derive(Clone, Copy)]
struct NSSize {
    width: f64,
    height: f64,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct NSPoint {
    x: f64,
    y: f64,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct NSRect {
    origin: NSPoint,
    size: NSSize,
}

unsafe impl objc::Encode for NSSize {
    fn encode() -> objc::Encoding {
        unsafe { objc::Encoding::from_str("{CGSize=dd}") }
    }
}

unsafe impl objc::Encode for NSPoint {
    fn encode() -> objc::Encoding {
        unsafe { objc::Encoding::from_str("{CGPoint=dd}") }
    }
}

unsafe impl objc::Encode for NSRect {
    fn encode() -> objc::Encoding {
        unsafe { objc::Encoding::from_str("{CGRect={CGPoint=dd}{CGSize=dd}}") }
    }
}

const A4_WIDTH: f64 = 595.28;
const A4_HEIGHT: f64 = 841.89;
const MARGIN_V: f64 = 39.6;
const MARGIN_H: f64 = 43.2;

extern "C" {
    fn CGPDFContextCreateWithURL(url: *mut Object, media_box: *const NSRect, auxiliary: *mut Object) -> *mut std::ffi::c_void;
    fn CGContextBeginPage(context: *mut std::ffi::c_void, media_box: *const NSRect);
    fn CGContextEndPage(context: *mut std::ffi::c_void);
    fn CGPDFContextClose(context: *mut std::ffi::c_void);
    fn CGContextTranslateCTM(context: *mut std::ffi::c_void, tx: f64, ty: f64);
}

fn nsstring(text: &str) -> *mut Object {
    unsafe {
        let cstring = CString::new(text).unwrap_or_default();
        msg_send![class!(NSString), stringWithUTF8String: cstring.as_ptr()]
    }
}

/// 对当前 WebView 的指定区域发起一次 createPDF，结果经 mpsc 回传
pub unsafe fn initiate_slice_pdf(
    webview: *mut Object,
    offset_y: f64,
    width: f64,
    height: f64,
    tx: std::sync::mpsc::Sender<Result<Vec<u8>, String>>,
) {
    let config: *mut Object = msg_send![class!(WKPDFConfiguration), alloc];
    let config: *mut Object = msg_send![config, init];
    if config.is_null() {
        let _ = tx.send(Err("WKPDFConfiguration 不可用".to_string()));
        return;
    }
    let rect = NSRect {
        origin: NSPoint { x: 0.0, y: offset_y },
        size: NSSize { width, height },
    };
    let _: () = msg_send![config, setRect: rect];

    let handler = block::ConcreteBlock::new(move |data: *mut Object, error: *mut Object| {
        if data.is_null() {
            let message = if error.is_null() {
                "createPDF 返回 nil".to_string()
            } else {
                let description: *mut Object = msg_send![error, description];
                let cstring: *const i8 = msg_send![description, UTF8String];
                if cstring.is_null() {
                    "createPDF 失败".to_string()
                } else {
                    CStr::from_ptr(cstring).to_string_lossy().to_string()
                }
            };
            let _ = tx.send(Err(message));
        } else {
            let length: usize = msg_send![data, length];
            let pointer: *const u8 = msg_send![data, bytes];
            let bytes = std::slice::from_raw_parts(pointer, length).to_vec();
            let _ = tx.send(Ok(bytes));
        }
    })
    .copy();

    let _: () = msg_send![webview, createPDFWithConfiguration: config completionHandler: &*handler];
    // 回调由 WebKit 持有，这里放弃所有权避免提前释放
    std::mem::forget(handler);
}

/// 把每页切片绘制到 A4 页面（带 Electron 版同款边距）后写出单个 PDF
pub unsafe fn write_pages_a4(slices: &[Vec<u8>], output_path: &str) -> Result<usize, String> {
    let page_box = NSRect {
        origin: NSPoint { x: 0.0, y: 0.0 },
        size: NSSize {
            width: A4_WIDTH,
            height: A4_HEIGHT,
        },
    };
    let path_string = nsstring(output_path);
    let url: *mut Object = msg_send![class!(NSURL), fileURLWithPath: path_string];
    let context = CGPDFContextCreateWithURL(url, &page_box, std::ptr::null_mut());
    if context.is_null() {
        return Err("CGPDFContext 创建失败".to_string());
    }

    let mut written = 0usize;
    for slice in slices {
        let data: *mut Object = msg_send![class!(NSData), dataWithBytes: slice.as_ptr() length: slice.len()];
        let document: *mut Object = msg_send![class!(PDFDocument), alloc];
        let document: *mut Object = msg_send![document, initWithData: data];
        if document.is_null() {
            continue;
        }
        let page: *mut Object = msg_send![document, pageAtIndex: 0usize];
        if page.is_null() {
            continue;
        }
        CGContextBeginPage(context, &page_box);
        CGContextTranslateCTM(context, MARGIN_H, MARGIN_V);
        // kPDFDisplayBoxMediaBox = 0
        let _: () = msg_send![page, drawWithBox: 0usize toContext: context];
        CGContextEndPage(context);
        written += 1;
    }
    CGPDFContextClose(context);
    if written == 0 {
        return Err("没有生成任何页面".to_string());
    }
    Ok(written)
}

/// 依据内容高度切页，逐页 createPDF 后合并为 A4 文档
pub fn export_sliced(
    window: &tauri::WebviewWindow,
    output_path: &str,
    css_width: f64,
    css_height: f64,
) -> Result<serde_json::Value, String> {
    let content_height = A4_HEIGHT - MARGIN_V * 2.0;
    let width = css_width.min(A4_WIDTH - MARGIN_H * 2.0);
    let page_count = ((css_height / content_height).ceil() as usize).max(1);

    let mut slices: Vec<Vec<u8>> = Vec::with_capacity(page_count);
    for index in 0..page_count {
        let offset_y = index as f64 * content_height;
        let (tx, rx) = std::sync::mpsc::channel::<Result<Vec<u8>, String>>();
        window
            .with_webview(move |platform_webview| {
                let webview = platform_webview.inner() as *mut Object;
                unsafe {
                    initiate_slice_pdf(webview, offset_y, width, content_height, tx);
                }
            })
            .map_err(|error| error.to_string())?;
        match rx.recv_timeout(std::time::Duration::from_secs(60)) {
            Ok(Ok(bytes)) => slices.push(bytes),
            Ok(Err(message)) => return Err(format!("第 {} 页失败：{}", index + 1, message)),
            Err(error) => return Err(format!("第 {} 页超时：{}", index + 1, error)),
        }
    }

    let pages = unsafe { write_pages_a4(&slices, output_path)? };
    let bytes = std::fs::metadata(output_path).map(|meta| meta.len()).unwrap_or(0);
    Ok(serde_json::json!({
        "ok": bytes > 0,
        "pages": pages,
        "bytes": bytes,
        "path": output_path,
        "cssWidth": width,
        "cssHeight": css_height,
    }))
}
