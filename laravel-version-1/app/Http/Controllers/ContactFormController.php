<?php

namespace App\Http\Controllers;

use GrantHolle\Altcha\Rules\ValidAltcha;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Validator;

class ContactFormController extends Controller
{
    /**
     * Keys for contact form submissions
     */
    private const KEYS = [
        '123' => [
            'emailTo' => 'adam@mellorad.com',
        ],
    ];

    /**
     * Store a new contact form submission
     */
    public function store(Request $request): JsonResponse
    {
        // Check key
        $key = $request->input('key');
        $emailTo = self::KEYS[$key]['emailTo'] ?? null;
        if (! $emailTo) {
            return response()->json([
                'message' => 'Invalid key',
            ], 400);
        }

        // Validate input
        $validator = Validator::make($request->all(), [
            'name' => 'required|string|max:255',
            'email' => 'required|email|max:255',
            'message' => 'required|string|max:500',
            'altcha' => ['required', new ValidAltcha],
        ]);

        if ($validator->fails()) {
            return response()->json([
                'message' => 'Validation failed',
                'errors' => $validator->errors(),
            ], 422);
        }

        // Send email via useSend
        try {
            $apiKey = config('mail.usesend.api_key');
            $fromAddress = config('mail.from.address');
            $fromName = config('mail.from.name');

            if (! $apiKey) {
                return response()->json([
                    'message' => 'Email service not configured',
                ], 500);
            }

            $textContent = "Name: {$request->input('name')}\n\n".
                "Email: {$request->input('email')}\n\n".
                "Message:\n{$request->input('message')}";

            $htmlContent = '<p><strong>Name:</strong> '.htmlspecialchars($request->input('name')).'</p>'.
                '<p><strong>Email:</strong> '.htmlspecialchars($request->input('email')).'</p>'.
                '<p><strong>Message:</strong></p>'.
                '<p>'.nl2br(htmlspecialchars($request->input('message'))).'</p>';

            $response = Http::withHeaders([
                'Authorization' => 'Bearer '.$apiKey,
            ])->post('https://usesend.mellorad.com/api/v1/emails', [
                'to' => $emailTo,
                'from' => '"' . $fromName . '" <' . $fromAddress . '>',
                'subject' => 'New Contact Form Submission',
                'html' => $htmlContent,
                'text' => $textContent,
                'reply_to' => $request->input('email'),
            ]);

            if (! $response->successful()) {
                return response()->json([
                    'message' => 'Failed to send email',
                    'error' => config('app.debug') ? $response->body() : 'An error occurred',
                ], 500);
            }
        } catch (\Exception $e) {
            return response()->json([
                'message' => 'Failed to send email',
                'error' => config('app.debug') ? $e->getMessage() : 'An error occurred',
            ], 500);
        }

        return response()->json([
            'message' => 'Contact form submitted successfully',
        ], 201);
    }
}
